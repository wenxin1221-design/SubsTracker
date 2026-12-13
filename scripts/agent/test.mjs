import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { reconcile } from './reconcile.mjs';
import { report } from './report.mjs';
import { snapshot } from '../../src/api/agent-model.js';

const row = { id:'1', name:'One 20 TB', currency:'USD', amount:9, isActive:true,
  notes:'hidden', paymentHistory:[{date:'2026-10-01T18:00:00Z',amount:9,currency:'USD',note:'hidden'}] };
const r = {sourceId:'a',name:'one20TB',event:'paid',date:'2026-10-02',amount:9,currency:'USD'};

test('账单核对区分时区、同名、重复、取消及退款',async()=>{
  const item = await snapshot(row);
  const rows = reconcile([item],[r,r,{...r,sourceId:'b',event:'cancelled'},{...r,sourceId:'c',event:'refund'}]);
  assert.match(rows[0].status,/已有/);
  assert.match(rows[1].status,/来源重复/);
  assert.match(rows[2].status,/权益/);
  assert.match(rows[3].status,/退款/);
  assert.match(reconcile([item,item],[r])[0].status,/同名/);
  assert.match(reconcile([],[r])[0].status,/未匹配/);
});

test('不同邮箱的来源编号独立，跨邮箱同名不自动归到同一订阅',async()=>{
  const item=await snapshot(row);
  const a={...r,mailboxId:'main'}, b={...r,mailboxId:'work'};
  const results=reconcile([item],[a,b,a]);
  assert.deepEqual(results.map(x=>x.mailboxId),['main','work','main']);
  for(const result of results.slice(0,2)){
    assert.match(result.status,/跨邮箱/);
    assert.equal(result.id,undefined);
  }
  assert.match(results[2].status,/来源重复/);
  assert.equal(reconcile([item],[a,{...b,name:'Other'}])[0].id,item.id);
  assert.match(reconcile([item],[r,a])[0].status,/跨邮箱/);
});

test('北京时间跨年，停用历史仍统计，自动、未知及缺币种记录独立列出',()=>{
  const date='2026-12-31T16:00:00Z';
  const now=new Date(date);
  const payment={date,type:'manual',amount:0.1,currency:'USD'};
  const s={...row,category:'AI',payments:[payment,{...payment,amount:0.2},
    {...payment,date:'2026-12-31T15:59:59Z',amount:100},
    {...payment,type:'auto',currency:undefined},{...payment,type:'auto',amount:25},
    {...payment,type:'other'},{...payment,date:null}]};
  const stopped={...s,id:'2',isActive:false,payments:[{...payment,currency:'CNY',amount:99}]};
  const result=report([s,stopped],{detail:true},now);
  assert.equal(result.today,'2027-01-01');
  assert.deepEqual(result.payments.recorded.totals,{USD:0.3,CNY:99});
  assert.deepEqual(result.payments.automatic,{count:2,totals:{USD:25},excluded:1});
  assert.equal(result.payments.unknown.count,1);
  assert.equal(result.payments.undated,1);
  assert.equal(result.ledger.length,6);
  assert.equal(result.status.stopped,1);
  assert.equal(result.status.missingExpiry,1);
  assert.throws(()=>report([],{from:'2026-12-01',to:'2026-01-01'},now));
});

test('到期预算只计算窗口内启用项，支持名称和分类过滤',()=>{
  const now=new Date('2026-12-13T00:00:00Z');
  const records=['2026-12-12','2026-12-13','2026-12-14','2026-12-15'].map((expiryDate,i)=>
    ({...row,id:String(i),category:'AI',expiryDate,autoRenew:i===1,amount:i===2?null:9}));
  records.push({...records[1],isActive:false},{...records[1],category:'其他'},{...records[1],name:'Demo'});
  const result=report(records,{category:'ai',query:'one',days:1},now);
  assert.deepEqual(result.upcoming.all,{count:2,totals:{USD:9},excluded:1});
  assert.equal(result.upcoming.autoRenew.count,1);
  assert.equal(result.overdue.length,1);
  assert.equal(result.categories[0].active,4);
  assert.equal(result.ledger,undefined);
});

test('真实 stdio 握手、摘要过滤、建议预览及离线禁写',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'subs-agent-'));
  const file=join(dir,'input.json');
  const client=new Client({name:'local-test',version:'1'});
  t.after(async()=>{ await client.close(); await rm(dir,{recursive:true}); });
  await writeFile(file,JSON.stringify({format:'substracker-backup',includeSecrets:false,
    config:{secret:'hidden'},subscriptions:[row]}));
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('./server.mjs',import.meta.url))],env:{SUBS_BACKUP:file}}));
  assert.deepEqual((await client.listTools()).tools.map(t=>t.name).sort(),
    ['list_subscriptions','propose_change','reconcile_receipts','subscription_report']);
  const call=(name,args={})=>client.callTool({name,arguments:args});
  const result=await call('list_subscriptions');
  const stats=JSON.parse((await call('subscription_report',{days:90})).content[0].text);
  assert.equal(stats.status.active,1);
  assert.match(stats.source,/离线/);
  assert.doesNotMatch(JSON.stringify(stats),/hidden/);
  assert.doesNotMatch(JSON.stringify(result),/hidden/);
  const [item]=JSON.parse(result.content[0].text);
  assert.deepEqual(item,JSON.parse(JSON.stringify(await snapshot(row))));
  await writeFile(file,JSON.stringify({format:'substracker-summary',items:[item]}));
  assert.match((await call('reconcile_receipts',{receipts:[r]})).content[0].text,/已有/);
  const multi=await call('reconcile_receipts',{receipts:[{...r,mailboxId:'main'},{...r,mailboxId:'work'}]});
  assert.deepEqual(JSON.parse(multi.content[0].text).map(x=>x.mailboxId),['main','work']);
  const patch={action:'notes',id:item.id,revision:item.revision,notes:'reviewed',reason:'test'};
  assert.deepEqual(JSON.parse((await call('propose_change',patch)).content[0].text).preview,patch);
  assert.equal((await call('propose_change',{...patch,submit:true})).isError,true);
  await writeFile(file,JSON.stringify({format:'substracker-backup',includeSecrets:true,subscriptions:[row]}));
  assert.equal((await call('list_subscriptions')).isError,true);
});
