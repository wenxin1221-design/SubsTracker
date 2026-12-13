import * as repo from '../../data/subscriptions.repo.js';
import { manualRenewSubscription, createSubscription } from '../../data/subscriptions.js';
import { defaultPresetRules, replaceForSubscription } from '../../data/reminders.repo.js';
import { digest, validProposal, snapshot } from '../agent-model.js';
import { parseDateInputInTimezone, getTimezoneMidnightTimestamp } from '../../core/time.js';
import { getConfig } from '../../data/config.js';

const pending = 'agent:pending:';
const audit = 'agent:audit:';
const ttl = { expirationTtl: 7 * 86400 };
const logTTL = { expirationTtl: 90 * 86400 };
const reply = (data, status = 200) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store' }
});
const fail = (message, status = 400) => reply({ message }, status);

async function inspect(env, p) {
  const zone = (await getConfig(env)).TIMEZONE || 'Asia/Shanghai';
  const today = getTimezoneMidnightTimestamp(new Date(), zone);
  const midnight = date => parseDateInputInTimezone(date, zone).getTime();
  if (p.action === 'create') {
    if (midnight(p.startDate) > today || midnight(p.expiryDate) < today) return null;
    const norm = s => s.normalize('NFKC').trim().toLowerCase();
    if ((await repo.listAll(env, true)).some(s => norm(s.name) === norm(p.name))) return null;
    return { name: p.name };
  }
  const s = await repo.getById(env, p.id, p.action === 'restore');
  if (!s || s.id !== p.id || await digest(s) !== p.revision) return null;
  if (p.action === 'restore' && !(Date.parse(s.agentTrash?.until) > Date.now())) return null;
  if (p.action === 'edit' && p.expiryDate && s.useLunar) return null;
  if (p.action === 'deactivate' && !s.isActive) return null;
  if (p.action === 'renew') {
    const paid = midnight(p.paymentDate);
    if (!s.isActive || s.currency !== p.currency || paid > today ||
      (s.lastPaymentDate && paid <= getTimezoneMidnightTimestamp(new Date(s.lastPaymentDate), zone)) ||
      (s.paymentHistory || []).some(x => getTimezoneMidnightTimestamp(new Date(x.date), zone) >= paid)) return null;
  }
  return s;
}

async function apply(env, p, current) {
  if (p.action === 'create') {
    const result = await createSubscription({ ...p, periodValue: 1, reminderUnit: 'day', reminderValue: 7 }, env);
    if (!result.success) throw Error();
    await replaceForSubscription(env, result.subscription.id, defaultPresetRules());
    return result.subscription;
  }
  if (p.action === 'renew') {
    const result = await manualRenewSubscription(p.id, env, {
      paymentDate: p.paymentDate, amount: p.amount, note: '人工确认 Agent 续费建议'
    });
    if (!result.success) throw Error();
    return result.subscription;
  }
  const updated = {...current,updatedAt:new Date().toISOString()};
  switch (p.action) {
    case 'notes': updated.notes = p.notes; break;
    case 'deactivate': updated.isActive = false; break;
    case 'edit':
      for (const key of ['category','amount','autoRenew','isActive']) {
        if (Object.hasOwn(p,key)) updated[key] = p[key];
      }
      if (p.expiryDate) {
        const zone = (await getConfig(env)).TIMEZONE || 'Asia/Shanghai';
        updated.expiryDate = parseDateInputInTimezone(p.expiryDate, zone).toISOString();
      }
      break;
    case 'trash':
      updated.agentTrash = { wasActive:current.isActive === true, at:updated.updatedAt,
        until:new Date(Date.now()+30*86400000).toISOString() };
      updated.isActive = false;
      break;
    case 'restore':
      updated.isActive = current.agentTrash.wasActive === true;
      delete updated.agentTrash;
      break;
    default: throw Error();
  }
  return repo.save(env, updated);
}

async function submit(env, p) {
  if (!validProposal(p)) return fail('建议字段不合法');
  const kv = env.SUBSCRIPTIONS_KV;
  const id = await digest(Object.keys(p).sort().filter(k => k !== 'reason').map(k => [k, p[k]]));
  if (await kv.get(audit + id)) return fail('此建议已处理或待核查', 409);
  if (await kv.get(pending + id)) return reply({ id, duplicate: true });
  const current = await inspect(env, p);
  if (!current) return fail('订阅已变化、日期冲突或重复，请重新核对', 409);
  const before = p.action === 'notes' ? current.notes : p.action === 'deactivate' ?
    current.isActive : p.action === 'edit' ? Object.fromEntries(
      ['category','amount','expiryDate','autoRenew','isActive'].filter(k=>Object.hasOwn(p,k)).map(k=>[k,current[k]??null])
    ) : p.action === 'restore' ? current.agentTrash : p.action === 'trash' ?
      {isActive:current.isActive,expiryDate:current.expiryDate} : current.expiryDate;
  const item = { id, name: current.name, before, proposal: p, created: new Date().toISOString() };
  await kv.put(pending + id, JSON.stringify(item), ttl);
  return reply({ id }, 201);
}

async function decide(env, id, decision, actor, nonce) {
  const kv = env.SUBSCRIPTIONS_KV;
  const item = await kv.get(pending + id, 'json');
  if (!item || await kv.get(audit + id)) return fail('已处理或已过期', 409);
  const p = item.proposal;
  if (!validProposal(p)) return fail('建议无效');
  const requiresTicket = actor === 'review' || ['trash','restore','edit'].includes(p.action);
  if (requiresTicket && !env.REVIEW_GATE) return fail('独立审批尚未配置', 503);
  if (decision === 'preview' && !env.REVIEW_GATE) return reply({item});
  const approve = decision === 'approve';
  const current = approve && await inspect(env, p);
  if (approve && !current) return fail('数据已变化或存在重复付款，请驳回并重新核对', 409);
  if (env.REVIEW_GATE) {
    const gate = env.REVIEW_GATE.get(env.REVIEW_GATE.idFromName(id));
    const answer = await gate.fetch('https://review.internal/', {
      method:'POST', body:JSON.stringify({operation:decision, actor, nonce, fingerprint:await digest(item),
        trash:p.action === 'trash'})
    });
    if (!answer.ok) return fail('已处理或授权失效，请核查结果',409);
    const ticket = await answer.json();
    if (decision === 'preview') return reply({item,...ticket});
    if (ticket.second) return reply(ticket,202);
    if (!ticket.accepted) return fail('未授权',403);
  }
  const record = { id, actor, name: item.name, action: p.action, at: new Date().toISOString(),
    status: approve ? '待核查' : '已驳回', subId: p.id };
  // Store intent before mutation. Never auto-retry an uncertain write.
  await kv.put(audit + id, JSON.stringify(record), logTTL);
  if (approve) {
    const updated = await apply(env, p, current);
    record.status = '已确认';
    record.subId = updated.id;
    record.after = await digest(updated);
    await kv.put('agent:done:' + id, JSON.stringify(record), logTTL);
  }
  await kv.delete(pending + id);
  return reply(record);
}

async function page(kv, prefix, cursor) {
  const list = await kv.list({ prefix, cursor: cursor || undefined, limit: 20 });
  const rows = await Promise.all(list.keys.map(async k => {
    const row = await kv.get(k.name, 'json');
    if (row?.status === '待核查') return (await kv.get('agent:done:' + row.id, 'json')) || row;
    return row;
  }));
  return reply({ items: rows.filter(Boolean),
    cursor: list.list_complete ? null : list.cursor });
}

// Caller must verify identity. Machine requests never get review access.
export async function agentRequest(request, env, path, admin = false, reviewer = false) {
  try {
    const url = new URL(request.url);
    if (request.method === 'GET') {
      if (path === '/trash') {
        const rows = (await repo.listAll(env,true)).filter(s=>s.agentTrash);
        return reply({items:await Promise.all(rows.map(async s=>({
          id:s.id,name:s.name,revision:await digest(s),until:s.agentTrash.until,
          wasActive:s.agentTrash.wasActive,restorable:Date.parse(s.agentTrash.until)>Date.now()
        })))});
      }
      const status = /^\/status\/([a-f0-9]{64})$/.exec(path);
      if (status) {
        const id=status[1], kv=env.SUBSCRIPTIONS_KV;
        const done=await kv.get('agent:done:'+id,'json');
        if (done) {
          const current=await repo.getById(env,done.subId,true);
          return reply({id,status:done.status,subId:done.subId,verified:!!current && await digest(current)===done.after});
        }
        const record=await kv.get(audit+id,'json');
        return reply({id,status:record?.status || (await kv.get(pending+id)?'待审核':'未找到或已过期')});
      }
      if (path === '/subscriptions') {
        const items = await Promise.all((await repo.listAll(env)).map(snapshot));
        return reply({ items });
      }
      if (admin && ['/proposals','/audit'].includes(path)) {
        return await page(env.SUBSCRIPTIONS_KV, path === '/audit' ? audit : pending, url.searchParams.get('cursor'));
      }
    }
    if (request.method !== 'POST') return fail('不支持该操作', 405);
    if (admin && (request.headers.get('Origin') !== url.origin ||
      request.headers.get('X-Subs-Review') !== '1')) return fail('请在后台操作', 403);
    if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') return fail('仅支持 JSON', 415);
    const match = /^\/proposals\/([a-f0-9]{64})\/(preview|approve|reject)$/.exec(path);
    if ((admin || reviewer) && match) return await decide(env, match[1], match[2],
      reviewer?'review':'admin',request.headers.get('X-Review-Nonce'));
    if (path !== '/proposals') return fail('不支持该操作', 403);
    if (!request.body) return fail('缺少建议');
    const data = new Uint8Array(4096);
    let length = 0;
    for await (const chunk of request.body) {
      if (length + chunk.length > data.length) return fail('建议长度超限', 413);
      data.set(chunk, length);
      length += chunk.length;
    }
    let p;
    try { p = JSON.parse(new TextDecoder().decode(data.subarray(0, length))); }
    catch { return fail('JSON 格式错误'); }
    return await submit(env, p);
  } catch {
    return fail('操作未确认，请核查台账和审计记录，勿直接重试', 503);
  }
}
