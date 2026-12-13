// Shared by the Worker and the local MCP process. Never export raw KV objects.
export function summary(s) {
  const { id, name, category, currency, amount, periodUnit, periodValue,
    expiryDate, autoRenew, isActive } = s;
  return { id, name, category, currency, amount, periodUnit, periodValue,
    expiryDate, autoRenew, isActive, endOfMonth:s.endOfMonth, useLunar:s.useLunar, payments: (s.paymentHistory || [])
      .map(({ date, amount, currency, type }) => ({ date, amount, currency, type })) };
}

export async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
}

export async function snapshot(s) {
  return { ...summary(s), revision: await digest(s) };
}

const text = (x, max) => typeof x === 'string' && x.trim().length > 0 &&
  x.length <= max && !/[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(x);
const price = x => Number.isFinite(x) && x > 0 && x <= 1e8;
const date = x => typeof x === 'string' && /^20\d\d-\d\d-\d\d$/.test(x) &&
  Number.isFinite(Date.parse(x)) && new Date(x).toISOString().startsWith(x);
const exact = (obj, keys) => Object.keys(obj).length === keys.length &&
  keys.every(k => Object.hasOwn(obj, k));

export function validProposal(p) {
  if (!p || typeof p !== 'object' || !text(p.reason, 180)) return false;
  const common = ['action', 'reason'];
  if (p.action === 'create') {
    return exact(p, [...common, 'name', 'amount', 'currency', 'periodUnit',
      'startDate', 'expiryDate', 'autoRenew']) && text(p.name, 80) &&
      price(p.amount) && typeof p.currency === 'string' && /^[A-Z]{3}$/.test(p.currency) &&
      ['month', 'year'].includes(p.periodUnit) && typeof p.autoRenew === 'boolean' &&
      date(p.startDate) && date(p.expiryDate) && p.startDate < p.expiryDate;
  }
  if (!text(p.id, 80) || typeof p.revision !== 'string' || !/^[a-f0-9]{64}$/.test(p.revision)) return false;
  const target = [...common, 'id', 'revision'];
  switch (p.action) {
    case 'edit': {
      const checks = {
        amount: price, category: x => text(x, 60), expiryDate: date,
        autoRenew: x => typeof x === 'boolean', isActive: x => typeof x === 'boolean'
      };
      const fields = Object.keys(p).filter(k => !target.includes(k));
      return fields.length > 0 && fields.every(k => Object.hasOwn(checks,k) && checks[k](p[k]));
    }
    case 'trash':
    case 'restore': return exact(p, target);
    case 'notes': return exact(p, [...target, 'notes']) && text(p.notes, 400);
    case 'deactivate': return exact(p, target);
    case 'renew': return exact(p, [...target, 'paymentDate', 'amount', 'currency']) &&
      date(p.paymentDate) && price(p.amount) && typeof p.currency === 'string' &&
      /^[A-Z]{3}$/.test(p.currency);
    default: return false;
  }
}
