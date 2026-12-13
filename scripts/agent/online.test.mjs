import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP 通过回环地址读取真实 Worker 测试台账，统计与建议均不改账', {timeout:45000}, async t=>{
  const local = path => fileURLToPath(new URL(path,import.meta.url));
  const token='st_agent_'+randomBytes(32).toString('hex');
  const reviewer='st_review_'+randomBytes(32).toString('hex');
  const worker=await unstable_dev(local('../../src/dev.js'),{
    config:local('../../wrangler.dev.toml'),local:true,ip:'127.0.0.1',port:0,persist:false,
    experimental:{disableExperimentalWarning:true,watch:false,disableDevRegistry:true},
    logLevel:'error',vars:{REVIEW_CREDENTIAL:JSON.stringify({
      sha256:createHash('sha256').update(reviewer).digest('hex'),scope:'review',expiresAt:Date.now()+60000
    }),AGENT_CREDENTIAL:JSON.stringify({
      sha256:createHash('sha256').update(token).digest('hex'),scope:'propose',expiresAt:Date.now()+60000
    })}
  });
  const client=new Client({name:'report-smoke',version:'1'});
  t.after(async()=>{try {await client.close();} finally {await worker.stop();}});
  const url='http://127.0.0.1:'+worker.port;
  const post=(path,obj,headers={})=>fetch(url+'/api/'+path,{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(obj)});
  const login=await post('login',{username:'admin',password:'password'});
  assert.equal(login.status,200);
  const Cookie=login.headers.get('set-cookie').split(';')[0];
  const create=await post('subscriptions',{name:'Mock AI',category:'AI',amount:99,currency:'USD',
    startDate:'2026-12-01',expiryDate:'2099-12-01',periodValue:1,periodUnit:'year',autoRenew:false},{Cookie});
  assert.equal(create.status,201);
  await client.connect(new StdioClientTransport({command:process.execPath,args:[local('./server.mjs')],
    env:{SUBS_URL:url,SUBS_TOKEN:token,SUBS_BACKUP:'',CF_ACCESS_CLIENT_ID:'',CF_ACCESS_CLIENT_SECRET:''}}));
  async function call(name,args={}) {
    const result=await client.callTool({name,arguments:args});
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  }
  const stats=await call('subscription_report',{from:'2026-12-01',to:'2026-12-31',category:'AI'});
  assert.equal(stats.source,'在线台账');
  assert.deepEqual(stats.payments.recorded.totals,{USD:99});
  const [s]=await call('list_subscriptions');
  const patch={id:s.id,revision:s.revision,action:'deactivate',reason:'模拟到期'};
  assert.deepEqual((await call('propose_change',patch)).preview,patch);
  const submitted=await call('propose_change',{...patch,submit:true});
  assert.match(submitted.id,/^[a-f0-9]{64}$/);
  assert.equal((await call('subscription_report')).status.active,1);
  const review=(id,op,nonce='',key=reviewer)=>post('agent/v1/proposals/'+id+'/'+op,{},
    {Authorization:'Bearer '+key,'X-Review-Nonce':nonce});
  assert.equal((await review(submitted.id,'preview','',token)).status,403);
  assert.equal((await review(submitted.id,'approve')).status,409);
  const reject=await (await review(submitted.id,'preview')).json();
  assert.equal((await review(submitted.id,'reject',reject.nonce)).status,200);
  assert.equal((await call('proposal_status',{id:submitted.id})).status,'已驳回');
  const change=async (target,action,extra={})=>{
    const {id}=await call('propose_change',{action,id:target.id,revision:target.revision,
      submit:true,reason:'本地验收',...extra});
    assert.ok(id);
    const preview=await (await review(id,'preview')).json();
    assert.equal(preview.item.proposal.action,action);
    assert.ok(preview.nonce);
    assert.equal((await review(id,'approve','wrong')).status,409);
    let nonce=preview.nonce;
    if(action==='trash'){
      const arm=await review(id,'approve',nonce);
      assert.equal(arm.status,202);
      assert.equal((await call('list_subscriptions')).length,1);
      assert.equal((await review(id,'approve',nonce)).status,409);
      nonce=(await arm.json()).nonce;
    }
    const attempts=await Promise.all([review(id,'approve',nonce),review(id,'approve',nonce)]);
    assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
    assert.equal((await call('proposal_status',{id})).verified,true);
  };
  await change(s,'edit',{amount:129,category:'Coding',expiryDate:'2099-12-02'});
  const [edited]=await call('list_subscriptions');
  assert.equal(edited.amount,129);
  assert.deepEqual(edited.payments,s.payments);
  const rules=async()=> (await fetch(url+'/api/subscriptions/'+s.id+'/reminders',{headers:{Cookie}})).json();
  const original=await rules();
  await change(edited,'trash');
  assert.equal((await call('list_subscriptions')).length,0);
  const [entry]=(await call('list_trash')).items;
  assert.equal(entry.wasActive,true);
  await change(entry,'restore');
  const [restored]=await call('list_subscriptions');
  assert.equal(restored.isActive,true);
  assert.deepEqual(restored.payments,s.payments);
  assert.deepEqual(await rules(),original);
  assert.deepEqual((await call('list_trash')).items,[]);
});
