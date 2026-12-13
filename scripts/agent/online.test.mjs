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
  const worker=await unstable_dev(local('../../src/index.js'),{
    config:local('../../wrangler.dev.toml'),local:true,ip:'127.0.0.1',port:0,persist:false,
    experimental:{disableExperimentalWarning:true,watch:false,disableDevRegistry:true},
    logLevel:'error',vars:{AGENT_CREDENTIAL:JSON.stringify({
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
});
