import { it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import { agentRequest } from '../../src/api/handlers/agent.js';
import * as repo from '../../src/data/subscriptions.repo.js';
import { createHash, randomBytes } from 'node:crypto';

let cookie, base;
const token = 'st_agent_' + randomBytes(32).toString('hex');
function credential(scope = 'propose', expiresAt = Date.now() + 60000) {
  return JSON.stringify({ sha256: createHash('sha256').update(token).digest('hex'), scope, expiresAt });
}
function machine(path, secret, body, headers = {}) {
  return app.request(origin+'/api/'+path, {
    method:body?'POST':'GET',body:body ? JSON.stringify(body) : undefined,
    headers:{ Authorization:'Bearer '+token, 'Content-Type':'application/json', ...headers }
  }, {SUBSCRIPTIONS_KV:kv, AGENT_CREDENTIAL:secret});
}
const kv = env.SUBSCRIPTIONS_KV;
const origin = 'https://example.test';
async function call(path, body, extra = {}) {
  if (/\/(approve|reject)$/.test(path) && !Object.hasOwn(extra,'X-Review-Nonce')) {
    const preview=await call(path.replace(/[^/]+$/,'preview'),{},extra);
    if (!preview.ok) return preview;
    extra={...extra,'X-Review-Nonce':(await preview.json()).nonce};
  }
  const headers = {Cookie:cookie, Origin:origin, 'X-Subs-Review':'1','Content-Type':'application/json',...extra};
  return app.request(origin+'/api/agent/v1/'+path, {headers,method:body?'POST':'GET',body:JSON.stringify(body)}, env);
}
async function submit(p) {
  const res = await call('proposals',p);
  expect(res.status).toBe(201);
  return 'proposals/'+(await res.json()).id;
}
beforeEach(async()=>{
  const list = await kv.list();
  await Promise.all(list.keys.map(k=>kv.delete(k.name)));
  await kv.put('config', JSON.stringify({ADMIN_USERNAME:'test',ADMIN_PASSWORD:'demo',JWT_SECRET:'test',TIMEZONE:'Asia/Shanghai'}));
  const login = await app.request('/api/login',{method:'POST',body:JSON.stringify({username:'test',password:'demo'})},env);
  cookie=login.headers.get('set-cookie').split(';')[0];
  // Independent fixtures must not share a revision with a previously consumed approval.
  await repo.save(env,{id:'1',createdAt:new Date().toISOString(),name:'Example',notes:'private',amount:9,currency:'USD',isActive:true,periodUnit:'month',periodValue:1,
    expiryDate:'2030-01-01T00:00:00Z',paymentHistory:[{date:'2020-01-01',amount:9,currency:'USD',note:'private'}]});
  const data = await (await call('subscriptions')).json();
  expect(JSON.stringify(data)).not.toContain('private');
  base={action:'notes',id:'1',revision:data.items[0].revision,reason:'核对',notes:'已核实'};
});
it('机器身份默认关闭，错误、过期、撤销及无效范围均拒绝',async()=>{
  const path='agent/v1/subscriptions';
  for(const secret of [undefined,'oops','{}',credential('admin'),credential('read',Date.now()-1)]) {
    expect((await machine(path,secret)).status).toBe(401);
  }
  for(const Authorization of ['Bearer st_agent_'+'0'.repeat(64),'Bearer demo','Basic demo']){
    expect((await machine(path,credential(),null,{Authorization,Cookie:cookie})).status).toBe(401);
  }
  expect((await machine(path,credential('read'))).status).toBe(200);
  expect((await machine(path,undefined)).status).toBe(401);
});
it('只读令牌可看摘要，提议令牌仅能提交，管理员独立审批',async()=>{
  const path='agent/v1/proposals';
  const read=credential('read');
  const res=await machine('agent/v1/subscriptions',read);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  const body=await res.text();
  expect(body).not.toContain('private');
  expect(JSON.parse(body).items[0].revision).toBe(base.revision);
  expect((await machine(path,read,base)).status).toBe(403);
  const secret=credential();
  const proposal=await machine(path,secret,base);
  expect(proposal.status).toBe(201);
  const {id}=await proposal.json();
  for(const route of [path,'agent/v1/audit','subscriptions','config','backup']){
    expect((await machine(route,secret,null,{Cookie:cookie})).status).toBe(403);
  }
  for(const route of [path+'/'+id+'/approve',path+'/'+id+'/reject','subscriptions','config','restore']){
    expect((await machine(route,secret,{}, {Cookie:cookie,Origin:origin,'X-Subs-Review':'1'})).status).toBe(403);
  }
  expect((await repo.getById(env,'1')).notes).toBe('private');
  expect((await call('proposals/'+id+'/approve',{})).ok).toBe(true);
  expect((await repo.getById(env,'1')).notes).toBe(base.notes);
});
it('第三方通知原有 Bearer 认证保持独立',async()=>{
  await kv.put('config',JSON.stringify({THIRD_PARTY_API_TOKEN:'notify-test'}));
  const notify = await machine('notify/',undefined,{}, {Authorization:'Bearer notify-test'});
  expect(notify.status).toBe(400);
  expect((await notify.json()).message).toContain('content');
});
it('待审页和审批接口同步拒绝管理员改名之前的会话',async()=>{
  const review=()=>app.request(origin+'/admin/agent',{headers:{Cookie:cookie}},env);
  const page=await review();
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('AI 变更审核');
  const config=await kv.get('config','json');
  await kv.put('config',JSON.stringify({...config,ADMIN_USERNAME:'renamed'}));
  expect((await review()).status).toBe(302);
  expect((await call('proposals')).status).toBe(401);
});
it('登录、同源和审批边界',async()=>{
  expect((await call('subscriptions',undefined,{Cookie:''})).status).toBe(401);
  expect((await call('proposals',base,{Origin:'https://other.test'})).status).toBe(403);
  const path=await submit(base);
  const req=new Request(origin,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  expect((await agentRequest(req,env,'/'+path+'/approve')).status).toBe(403);
  expect((await agentRequest(new Request(origin),env,'/audit')).ok).toBe(false);
});
it('备注最小更新，重复提交和审批受阻，保留记录',async()=>{
  const old=await repo.getById(env,'1');
  const path=await submit(base);
  expect((await (await call('proposals',base)).json()).duplicate).toBe(true);
  expect(await repo.getById(env,'1')).toEqual(old);
  expect((await call(path+'/approve',{})).status).toBe(200);
  expect(await repo.getById(env,'1')).toEqual({...old,notes:base.notes,updatedAt:expect.any(String)});
  expect((await call(path+'/approve',{})).status).toBe(409);
  expect((await (await call('audit')).json()).items[0].status).toBe('已确认');
});
it('过期建议不能覆盖新改动，驳回不写台账',async()=>{
  const path=await submit(base);
  const edited={...await repo.getById(env,'1'),amount:12};
  await repo.save(env,edited);
  expect((await call(path+'/approve',{})).status).toBe(409);
  expect((await call(path+'/reject',{})).status).toBe(200);
  expect(await repo.getById(env,'1')).toEqual(edited);
});
it('写入失败时保留待核查记录，禁止直接重试',async()=>{
  const path=await submit(base);
  const broken={SUBSCRIPTIONS_KV:{
    get:kv.get.bind(kv),
    put:async (key,...rest)=>{
      if(key==='sub:1') {
        await kv.get(key);
        throw Error('simulated write failure');
      }
      return kv.put(key,...rest);
    }
  }};
  const req=new Request(origin,{method:'POST',headers:{Origin:origin,'X-Subs-Review':'1','Content-Type':'application/json'},body:'{}'});
  const res=await agentRequest(req,broken,'/'+path+'/approve',true);
  expect(res.status).toBe(503);
  expect((await repo.getById(env,'1')).notes).toBe('private');
  expect((await (await call('audit')).json()).items[0].status).toBe('待核查');
  expect((await call(path+'/approve',{})).status).toBe(409);
});
it('拒绝额外字段、非法操作、异常值',async()=>{
  expect((await call('proposals',{...base,notes:'x'.repeat(5000)})).status).toBe(413);
  for(const change of [{amount:1},{action:'delete'},{notes:'<b>'},{notes:''},{revision:'abc'}]){
    expect((await call('proposals',{...base,...change})).status).toBe(400);
  }
});
it('移入回收站要求二次确认，过期后不自动删除或恢复',async()=>{
  const p={action:'trash',id:'1',reason:'停用',revision:base.revision};
  const path=await submit(p);
  expect((await call(path+'/approve',{}, {'X-Review-Nonce':'wrong'})).status).toBe(409);
  const check=await call(path+'/approve',{});
  expect(check.status).toBe(202);
  expect(await repo.getById(env,'1')).toBeTruthy();
  const {nonce}=await check.json();
  expect((await call(path+'/approve',{}, {'X-Review-Nonce':nonce})).status).toBe(200);
  expect(await repo.listAll(env)).toHaveLength(0);
  expect(await repo.deleteById(env,'1')).toBe(false);
  const saved=await repo.getById(env,'1',true);
  saved.agentTrash.until='2020-01-01T00:00:00Z';
  await repo.save(env,saved);
  const entry=(await (await call('trash')).json()).items[0];
  expect(entry.restorable).toBe(false);
  expect((await call('proposals',{...p,action:'restore',revision:entry.revision})).status).toBe(409);
  expect(await repo.getById(env,'1',true)).toEqual(saved);
});
it('登记续费只增加一笔并拦截同日再记',async()=>{
  const p={id:'1',revision:base.revision,reason:'凭账单',action:'renew',paymentDate:'2025-11-01',amount:9,currency:'USD'};
  const path=await submit(p);
  expect((await call(path+'/approve',{})).status).toBe(200);
  expect((await repo.getById(env,'1')).paymentHistory).toHaveLength(2);
  p.revision=(await (await call('subscriptions')).json()).items[0].revision;
  expect((await call('proposals',p)).status).toBe(409);
});
it('新建时创建默认提醒，停用不删除',async()=>{
  const p={action:'create',name:'New',reason:'新购',startDate:'2025-01-01',expiryDate:'2099-01-01',periodUnit:'year',autoRenew:false,amount:99,currency:'CNY'};
  const path=await submit(p);
  const result=await (await call(path+'/approve',{})).json();
  expect(await kv.get('reminder_rules:'+result.subId,'json')).toHaveLength(4);
  const stop=await submit({action:'deactivate',reason:'到期',id:result.subId,revision:result.after});
  expect((await call(stop+'/approve',{})).ok).toBe(true);
  expect((await repo.getById(env,result.subId)).isActive).toBe(false);
});
it('网页后台专用路由 /api/agent/review 仅限管理员会话，拒绝机器令牌',async()=>{
  const reviewCall = (p, body, extra = {}) => app.request(origin+'/api/agent/review/'+p, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: { Cookie: cookie, Origin: origin, 'X-Subs-Review': '1', 'Content-Type': 'application/json', ...extra }
  }, env);
  expect((await reviewCall('proposals', undefined, { Cookie: '' })).status).toBe(401);
  expect((await machine('agent/review/proposals', credential(), null, { Cookie: cookie })).status).toBe(403);
  expect((await machine('agent/review/subscriptions', credential('read'), null, { Cookie: cookie })).status).toBe(403);
  const path = await submit(base);
  const listRes = await reviewCall('proposals');
  expect(listRes.status).toBe(200);
  expect(listRes.headers.get('Cache-Control')).toBe('no-store');
  expect((await listRes.json()).items).toHaveLength(1);
  const preview = await reviewCall(path+'/preview', {});
  expect(preview.status).toBe(200);
  const { nonce } = await preview.json();
  expect((await reviewCall(path+'/approve', {}, { 'X-Review-Nonce': nonce })).status).toBe(200);
  expect((await repo.getById(env, '1')).notes).toBe(base.notes);
});
