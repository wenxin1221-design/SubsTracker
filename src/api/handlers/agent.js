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
    if ((await repo.listAll(env)).some(s => norm(s.name) === norm(p.name))) return null;
    return { name: p.name };
  }
  const s = await repo.getById(env, p.id);
  if (!s || s.id !== p.id || await digest(s) !== p.revision) return null;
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
  const patch = p.action === 'notes' ? { notes: p.notes } : { isActive: false };
  return repo.save(env, { ...current, ...patch, updatedAt: new Date().toISOString() });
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
    current.isActive : current.expiryDate;
  const item = { id, name: current.name, before, proposal: p, created: new Date().toISOString() };
  await kv.put(pending + id, JSON.stringify(item), ttl);
  return reply({ id }, 201);
}

async function decide(env, id, decision) {
  const kv = env.SUBSCRIPTIONS_KV;
  const item = await kv.get(pending + id, 'json');
  if (!item || await kv.get(audit + id)) return fail('已处理或已过期', 409);
  const p = item.proposal;
  if (!validProposal(p)) return fail('建议无效');
  const approve = decision === 'approve';
  const current = approve && await inspect(env, p);
  if (approve && !current) return fail('数据已变化或存在重复付款，请驳回并重新核对', 409);
  const record = { id, name: item.name, action: p.action, at: new Date().toISOString(),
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
export async function agentRequest(request, env, path, admin = false) {
  try {
    const url = new URL(request.url);
    if (request.method === 'GET') {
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
    const match = /^\/proposals\/([a-f0-9]{64})\/(approve|reject)$/.exec(path);
    if (admin && match) return await decide(env, match[1], match[2]);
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
