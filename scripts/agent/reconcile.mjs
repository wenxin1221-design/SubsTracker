const normalize = s => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

export function reconcile(items, receipts, bindings = []) {
  const seen = new Set();
  const sources = new Map();
  for (const r of receipts) {
    const key = normalize(r.name);
    if (!sources.has(key)) sources.set(key, new Set());
    sources.get(key).add(r.mailboxId ?? null);
  }
  return receipts.map(r => {
    const result = { sourceId: r.sourceId, name: r.name, event: r.event };
    if (r.mailboxId) result.mailboxId = r.mailboxId;
    const sourceKey = JSON.stringify([r.mailboxId ?? null, r.sourceId]);
    if (seen.has(sourceKey)) return { ...result, status: '来源重复，核对是否多行账单' };
    seen.add(sourceKey);
    const name = normalize(r.name);
    const bound = bindings.filter(b=>b.mailboxId===r.mailboxId && normalize(b.name)===name);
    if (bound.length > 1) return {...result,status:'邮箱绑定重复，需核对'};
    if (!bound.length && (sources.get(name).size > 1 || bindings.some(b=>normalize(b.name)===name))) {
      return { ...result, status: '跨邮箱同名，核对订阅账号或转发副本' };
    }
    const matches = items.filter(s => bound.length ? s.id===bound[0].id : normalize(s.name)===name);
    if (bound.length && !matches.length) return {...result,status:'邮箱绑定已失效，需核对'};
    if (matches.length !== 1) return { ...result, status: matches.length ? '同名，需核对账号' : '未匹配，核对别名或新增' };
    const s = matches[0];
    result.id = s.id;
    if (r.event !== 'paid') return { ...result, status: {
      cancelled: '核对自动续费及权益结束日', refund: '核对退款和服务状态',
      expired: s.isActive ? '核对是否停用' : '已停用', upcoming: '续费预告，未确认扣款'
    }[r.event] };
    if (r.amount == null || !r.currency) return { ...result, status: '缺金额或币种' };
    const same = s.payments.find(p => p.date && Number.isFinite(Date.parse(p.date)) && day.format(new Date(p.date)) === r.date &&
      p.currency === r.currency && p.amount != null && Number(p.amount) === r.amount);
    return { ...result, status: same?.type==='auto' ? '与自动生成记录一致，需核对实际收据' :
      same ? '同日同额已有记录，核对是否重复' :
      !s.isActive ? '停用后有扣款，需复核' :
      s.currency !== r.currency || s.amount == null || Number(s.amount) !== r.amount ?
        '金额或币种不一致' : '可能漏记付款，核对账期' };
  });
}
