const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
function localDay(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return clock.format(new Date(value));
}

// Keep currencies separate. A scheduler-generated record isn't proof of payment.
function bucket() {
  return { count: 0, totals: {}, excluded: 0 };
}

function add(group, amount, currency) {
  group.count++;
  const value = typeof amount === 'string' && amount.trim() ? Number(amount) : amount;
  const cents = Math.round(value * 100);
  if (!Number.isFinite(value) || !Number.isSafeInteger(cents) ||
      Math.abs(value * 100 - cents) > 1e-6 || !/^[A-Z]{3}$/.test(currency)) {
    group.excluded++;
    return;
  }
  const previous = Math.round((group.totals[currency] ?? 0) * 100);
  if (!Number.isSafeInteger(previous + cents)) throw Error('金额超出统计范围');
  group.totals[currency] = (previous + cents) / 100;
}

export function report(items, options = {}, now = new Date()) {
  const today = clock.format(now);
  const { from = today.slice(0, 4) + '-01-01', to = today, days = 30,
    category, query = '', detail = false } = options;
  if (from > to) throw Error('日期范围无效');
  const until = new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10);
  const payments = { recorded: bucket(), automatic: bucket(), unknown: bucket(), undated: 0 };
  const status = { active: 0, stopped: 0, unknown: 0, autoRenew: 0, missingExpiry: 0 };
  const upcoming = { all: bucket(), autoRenew: bucket(), entries: [] };
  const overdue = [], stopped = [], breakdown = new Map(), ledger = [];
  for (const s of items) {
    const label = s.category?.trim() || '未分类';
    if (category && label.toLowerCase() !== category.trim().toLowerCase()) continue;
    if (!s.name.toLowerCase().includes(query.trim().toLowerCase())) continue;
    if (!breakdown.has(label)) breakdown.set(label, { category: label, active: 0,
      recorded: bucket(), automatic: bucket(), upcoming: bucket() });
    const group = breakdown.get(label);
    const ref = { id: s.id, name: s.name };
    // Include historical payments even if a subscription has since stopped.
    for (const p of s.payments || []) {
      const date = localDay(p.date);
      if (!date) { payments.undated++; continue; }
      if (date < from || date > to) continue;
      const kind = p.type === 'auto' ? 'automatic' :
        ['initial', 'manual'].includes(p.type) ? 'recorded' : 'unknown';
      add(payments[kind], p.amount, p.currency);
      if (group[kind]) add(group[kind], p.amount, p.currency);
      if (detail) ledger.push({ ...ref, date, kind, amount:p.amount, currency:p.currency });
    }
    if (s.isActive === false) { status.stopped++; stopped.push(ref); continue; }
    if (s.isActive !== true) { status.unknown++; continue; }
    status.active++;
    group.active++;
    if (s.autoRenew === true) status.autoRenew++;
    const date = localDay(s.expiryDate);
    if (!date) { status.missingExpiry++; continue; }
    const entry = { ...ref, date, autoRenew:s.autoRenew, amount:s.amount, currency:s.currency };
    if (date < today) { overdue.push(entry); continue; }
    if (date > until) continue;
    upcoming.entries.push(entry);
    add(upcoming.all, s.amount, s.currency);
    add(group.upcoming, s.amount, s.currency);
    if (s.autoRenew === true) add(upcoming.autoRenew, s.amount, s.currency);
  }
  const byDate = (a,b) => a.date.localeCompare(b.date);
  upcoming.entries.sort(byDate);
  return { today, timezone:'Asia/Shanghai', paymentRange:{from,to}, expiryRange:{from:today,to:until},
    status, payments, upcoming, overdue:overdue.sort(byDate), stopped,
    categories:[...breakdown.values()], ...(detail ? { ledger:ledger.sort(byDate) } : {}),
    caveat:'仅据台账现存记录，非银行实扣。自动生成和未知类型单列。excluded 为金额或币种无法核算的条数。到期预算每项只统计下一期。' };
}
