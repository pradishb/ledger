// Data access and calculations for the personal Ledger (Supabase), with the service-role key.
// The service role bypasses row level security, so every insert sets user_id explicitly.
// Money is integer cents in the database; this module takes and returns major units (12.5 = 12.50).
import { createClient } from '@supabase/supabase-js';

const URL = process.env.SUPABASE_URL ?? 'https://gziwnkbcxsrbxfnyovge.supabase.co';
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!KEY) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set');

export const db = createClient(URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } });

const PAGE = 1000;
export const ACCOUNT_TYPES = ['bank', 'cash', 'credit', 'asset', 'liability'];

export const toCents = n => Math.round(Number(n) * 100);
export const fromCents = c => (c == null ? null : Math.round(Number(c)) / 100);
/** Today's date where the user is (LEDGER_TZ, default Asia/Kathmandu). */
export const today = () => new Date().toLocaleDateString('en-CA', { timeZone: process.env.LEDGER_TZ || 'Asia/Kathmandu' });

export function check(res) {
  if (res.error) {
    const e = res.error;
    throw new Error([e.message, e.details, e.hint].filter(Boolean).join(' — '));
  }
  return res.data;
}

async function fetchAll(table, select, order = 'id') {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const rows = check(await db.from(table).select(select).order(order).range(from, from + PAGE - 1));
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

// ---- owner -------------------------------------------------------------------------------------

let userId = process.env.LEDGER_USER_ID || null;
/** The single user every row belongs to. */
export async function owner() {
  if (userId) return userId;
  for (const t of ['accounts', 'transactions', 'categories']) {
    const rows = check(await db.from(t).select('user_id').limit(1));
    if (rows.length) return (userId = rows[0].user_id);
  }
  const { data, error } = await db.auth.admin.listUsers({ perPage: 2 });
  if (error) throw error;
  if (data.users.length !== 1) throw new Error('Set LEDGER_USER_ID: cannot tell which user owns the ledger');
  return (userId = data.users[0].id);
}

// ---- loading ----------------------------------------------------------------------------------

export async function load() {
  const [accounts, cats, payees, txns] = await Promise.all([
    fetchAll('accounts', 'id,name,type,group_name,opening_cents,sort,currency,hidden,tags,rate,created_at'),
    fetchAll('categories', 'id,name,parent_id,type,color'),
    fetchAll('payees', 'id,name,match'),
    fetchAll('transactions',
      'id,date,time,account_id,transfer_account_id,amount_cents,transfer_amount_cents,payment,info,payee_id,category_id,memo,tags,created_at,transaction_splits(position,category_id,memo,amount_cents)'),
  ]);
  for (const a of accounts) { a.opening_cents = Number(a.opening_cents); a.rate = a.rate == null ? null : Number(a.rate); a.tags ??= []; }
  for (const p of payees) p.match ??= [];
  for (const t of txns) {
    t.amount_cents = Number(t.amount_cents);
    t.transfer_amount_cents = t.transfer_amount_cents == null ? null : Number(t.transfer_amount_cents);
    t.tags ??= [];
    t.time = t.time?.slice(0, 5) ?? null;
    t.splits = (t.transaction_splits ?? []).sort((x, y) => x.position - y.position)
      .map(s => ({ category_id: s.category_id, memo: s.memo, amount_cents: Number(s.amount_cents) }));
    delete t.transaction_splits;
  }
  return index({ accounts, cats, payees, txns });
}

function index(d) {
  d.accMap = new Map(d.accounts.map(a => [a.id, a]));
  d.catMap = new Map(d.cats.map(c => [c.id, c]));
  d.payMap = new Map(d.payees.map(p => [p.id, p]));
  d.txnMap = new Map(d.txns.map(t => [t.id, t]));
  d.topOf = id => {
    const c = d.catMap.get(id);
    if (!c) return null;
    return c.parent_id ? d.catMap.get(c.parent_id) ?? c : c;
  };
  d.catType = id => d.topOf(id)?.type ?? 'exp';
  d.catLabel = id => {
    const c = d.catMap.get(id);
    if (!c) return null;
    return c.parent_id ? `${d.catMap.get(c.parent_id)?.name ?? '?'} › ${c.name}` : c.name;
  };
  /** A category and its subcategories. */
  d.catFamily = id => new Set([id, ...d.cats.filter(c => c.parent_id === id).map(c => c.id)]);
  return d;
}

// ---- name resolution -------------------------------------------------------------------------

const norm = s => String(s).trim().toLowerCase();

function pick(kind, list, ref, label) {
  if (ref == null || ref === '') return null;
  if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
    const hit = list.find(x => x.id === Number(ref));
    if (!hit) throw new Error(`No ${kind} with id ${ref}`);
    return hit;
  }
  const q = norm(ref);
  const exact = list.filter(x => norm(label(x)) === q || norm(x.name) === q);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new Error(`"${ref}" matches several ${kind}s: ${exact.map(x => `${label(x)} (id ${x.id})`).join(', ')}. Use an id.`);
  const part = list.filter(x => norm(label(x)).includes(q));
  if (part.length === 1) return part[0];
  if (part.length > 1) throw new Error(`"${ref}" matches several ${kind}s: ${part.slice(0, 15).map(x => `${label(x)} (id ${x.id})`).join(', ')}. Be more specific or use an id.`);
  return undefined;
}

export function resolveAccount(d, ref) {
  const a = pick('account', d.accounts, ref, x => x.name);
  if (a === undefined) throw new Error(`No account named "${ref}". Accounts: ${d.accounts.map(x => x.name).join(', ')}`);
  return a;
}

/** "Food › Groceries", "Food > Groceries", "Food/Groceries", a unique name, or an id. */
export function resolveCategory(d, ref) {
  if (ref == null || ref === '') return null;
  const s = String(ref);
  const parts = s.split(/\s*(?:›|>|\/|:)\s*/).filter(Boolean);
  if (parts.length === 2) {
    const [p, c] = parts.map(norm);
    const hit = d.cats.find(x => x.parent_id && norm(x.name) === c && norm(d.catMap.get(x.parent_id)?.name ?? '') === p);
    if (hit) return hit;
  }
  const c = pick('category', d.cats, ref, x => d.catLabel(x.id));
  if (c === undefined) throw new Error(`No category "${ref}". Use list_categories to see them.`);
  return c;
}

/** Finds a payee; creates it when `create` and it does not exist. Returns { payee, created }. */
export async function resolvePayee(d, ref, create = true) {
  if (ref == null || ref === '') return { payee: null, created: false };
  const p = pick('payee', d.payees, ref, x => x.name);
  if (p) return { payee: p, created: false };
  if (!create || /^\d+$/.test(String(ref))) throw new Error(`No payee "${ref}"`);
  const row = check(await db.from('payees').insert({ user_id: await owner(), name: String(ref).trim(), match: [] }).select('id,name,match').single());
  d.payees.push(row);
  d.payMap.set(row.id, row);
  return { payee: row, created: true };
}

// ---- presentation ----------------------------------------------------------------------------

export function showTxn(d, t) {
  const acc = d.accMap.get(t.account_id);
  const xacc = t.transfer_account_id ? d.accMap.get(t.transfer_account_id) : null;
  const out = {
    id: t.id,
    date: t.date,
    time: t.time ?? undefined,
    account: acc?.name ?? t.account_id,
    amount: fromCents(t.amount_cents),
    currency: acc?.currency,
  };
  if (xacc) {
    out.transfer_to = xacc.name;
    out.transfer_amount = fromCents(t.transfer_amount_cents ?? -t.amount_cents);
    out.transfer_currency = xacc.currency;
  } else {
    out.payee = t.payee_id ? d.payMap.get(t.payee_id)?.name ?? t.payee_id : null;
    out.category = t.splits.length ? 'Split' : t.category_id ? d.catLabel(t.category_id) : null;
  }
  if (t.splits.length) out.splits = t.splits.map(s => ({ category: d.catLabel(s.category_id), amount: fromCents(s.amount_cents), memo: s.memo || undefined }));
  if (t.memo) out.memo = t.memo;
  if (t.info) out.info = t.info;
  if (t.payment && t.payment !== 'None') out.payment = t.payment;
  if (t.tags.length) out.tags = t.tags;
  return out;
}

export const showAccount = (a, bal) => ({
  id: a.id, name: a.name, type: a.type, group: a.group_name || undefined, currency: a.currency,
  balance: bal == null ? undefined : fromCents(bal), opening: fromCents(a.opening_cents),
  hidden: a.hidden || undefined, tags: a.tags.length ? a.tags : undefined, rate: a.rate ?? undefined,
});

// ---- calculations ----------------------------------------------------------------------------

/** What a transaction does to account `acc`, in that account's currency (cents). */
export const amountFor = (t, acc) => (t.account_id === acc ? t.amount_cents : t.transfer_amount_cents ?? -t.amount_cents);

/** Balance per account (cents, own currency) including transactions dated on or before `asOf`. */
export function balances(d, asOf = today()) {
  const bal = new Map(d.accounts.map(a => [a.id, a.opening_cents]));
  for (const t of d.txns) {
    if (t.date > asOf) continue;
    if (bal.has(t.account_id)) bal.set(t.account_id, bal.get(t.account_id) + t.amount_cents);
    if (t.transfer_account_id && bal.has(t.transfer_account_id))
      bal.set(t.transfer_account_id, bal.get(t.transfer_account_id) + (t.transfer_amount_cents ?? -t.amount_cents));
  }
  return bal;
}

let ratesCache = null;
/** Units per 1 USD, keyed by upper-case ISO code; cached for 6 hours. */
export async function rates() {
  if (ratesCache && Date.now() - ratesCache.at < 6 * 3600e3) return ratesCache;
  const urls = [
    'https://latest.currency-api.pages.dev/v1/currencies/usd.min.json',
    'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.min.json',
  ];
  let last;
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`rates ${r.status}`);
      const j = await r.json();
      const perUsd = { USD: 1 };
      for (const [k, v] of Object.entries(j.usd)) if (/^[a-z]{3}$/.test(k) && v > 0) perUsd[k.toUpperCase()] = v;
      return (ratesCache = { at: Date.now(), date: j.date, perUsd });
    } catch (e) { last = e; }
  }
  if (ratesCache) return ratesCache;
  throw last;
}

export function converter(r, to) {
  to = to.toUpperCase();
  return (cents, from) => {
    if (from === to) return cents;
    const f = r.perUsd[from], t = r.perUsd[to];
    return f && t ? Math.round((cents / f) * t) : null;
  };
}

/** Income/expense entries (transfers excluded, splits expanded), each with cents in its account currency. */
export function flows(d, txns) {
  const out = [];
  for (const t of txns) {
    if (t.transfer_account_id) continue;
    const base = { id: t.id, date: t.date, account_id: t.account_id, payee_id: t.payee_id, tags: t.tags };
    if (t.splits.length) for (const s of t.splits) out.push({ ...base, category_id: s.category_id, cents: s.amount_cents });
    else out.push({ ...base, category_id: t.category_id, cents: t.amount_cents });
  }
  return out;
}

// ---- filtering -------------------------------------------------------------------------------

/** Applies a search filter (see filterSchema in tools.mjs) and returns matching transactions. */
export function filterTxns(d, f = {}) {
  let list = d.txns;
  if (f.ids?.length) { const s = new Set(f.ids); list = list.filter(t => s.has(t.id)); }
  if (f.from) list = list.filter(t => t.date >= f.from);
  if (f.to) list = list.filter(t => t.date <= f.to);
  if (f.accounts?.length) {
    const s = new Set(f.accounts.map(a => resolveAccount(d, a).id));
    list = list.filter(t => s.has(t.account_id) || s.has(t.transfer_account_id));
  }
  if (f.include_hidden_accounts === false) {
    list = list.filter(t => !d.accMap.get(t.account_id)?.hidden);
  }
  if (f.category != null) {
    const fam = d.catFamily(resolveCategory(d, f.category).id);
    list = list.filter(t => fam.has(t.category_id) || t.splits.some(s => fam.has(s.category_id)));
  }
  if (f.payee != null) {
    const p = pick('payee', d.payees, f.payee, x => x.name);
    if (!p) throw new Error(`No payee "${f.payee}"`);
    list = list.filter(t => t.payee_id === p.id);
  }
  if (f.no_payee) list = list.filter(t => !t.payee_id && !t.transfer_account_id);
  if (f.uncategorized) list = list.filter(t => !t.transfer_account_id && !t.splits.length && !d.catMap.has(t.category_id));
  if (f.kind === 'transfer') list = list.filter(t => t.transfer_account_id);
  else if (f.kind === 'expense') list = list.filter(t => !t.transfer_account_id && t.amount_cents < 0);
  else if (f.kind === 'income') list = list.filter(t => !t.transfer_account_id && t.amount_cents > 0);
  else if (f.kind === 'not_transfer') list = list.filter(t => !t.transfer_account_id);
  if (f.min_amount != null) list = list.filter(t => t.amount_cents >= toCents(f.min_amount));
  if (f.max_amount != null) list = list.filter(t => t.amount_cents <= toCents(f.max_amount));
  if (f.min_abs_amount != null) list = list.filter(t => Math.abs(t.amount_cents) >= toCents(f.min_abs_amount));
  if (f.max_abs_amount != null) list = list.filter(t => Math.abs(t.amount_cents) <= toCents(f.max_abs_amount));
  if (f.payment) list = list.filter(t => norm(t.payment) === norm(f.payment));
  if (f.tags?.length) { const s = new Set(f.tags.map(norm)); list = list.filter(t => t.tags.some(x => s.has(norm(x)))); }
  if (f.text) {
    let re;
    if (f.regex) re = new RegExp(f.text, 'i');
    const q = norm(f.text);
    const hay = t => [t.memo, t.info, d.payMap.get(t.payee_id)?.name, ...t.splits.map(s => s.memo)].filter(Boolean).join(' \n ');
    list = list.filter(t => (re ? re.test(hay(t)) : hay(t).toLowerCase().includes(q)));
  }
  return list;
}

/** Date, then time (rows without one come first in their day), then id. */
const byDate = (a, b) => {
  const x = a.date + (a.time ?? ''), y = b.date + (b.time ?? '');
  return x < y ? -1 : x > y ? 1 : a.id - b.id;
};
const SORTS = {
  date_desc: (a, b) => byDate(b, a),
  date_asc: byDate,
  amount_asc: (a, b) => a.amount_cents - b.amount_cents,
  amount_desc: (a, b) => b.amount_cents - a.amount_cents,
  abs_desc: (a, b) => Math.abs(b.amount_cents) - Math.abs(a.amount_cents),
  id_desc: (a, b) => b.id - a.id,
};
export const sortTxns = (list, by = 'date_desc') => [...list].sort(SORTS[by] ?? SORTS.date_desc);

// ---- payee matching (same rules as the Postgres trigger in 0006_payee_match.sql) -------------

export const matchText = t => ' ' + String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';

export function bestPayee(d, memo) {
  const mt = matchText(memo);
  let best = null, len = -1;
  for (const p of d.payees) for (const m of p.match) {
    const pm = matchText(m);
    if (pm === '  ') continue;
    if (mt.includes(pm) && (pm.length > len || (pm.length === len && p.id < best.id))) { best = p; len = pm.length; }
  }
  return best;
}

// ---- writes ----------------------------------------------------------------------------------

/** Updates many rows of a table by id, in chunks. */
export async function updateIn(table, ids, patch) {
  for (let i = 0; i < ids.length; i += 200) check(await db.from(table).update(patch).in('id', ids.slice(i, i + 200)));
}
export async function deleteIn(table, ids, col = 'id') {
  for (let i = 0; i < ids.length; i += 200) check(await db.from(table).delete().in(col, ids.slice(i, i + 200)));
}
