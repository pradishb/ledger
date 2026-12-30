// MCP tools for the personal Ledger. Amounts are major units (12.5 = 12.50) in the account's
// own currency; negative = money out. Accounts, categories and payees may be given by id or name.
import * as z from 'zod';
import {
  ACCOUNT_TYPES, amountFor, balances, bestPayee, check, converter, db, deleteIn, filterTxns, flows, fromCents, load, owner,
  rates, resolveAccount, resolveCategory, resolvePayee, showAccount, showTxn, sortTxns, toCents, today, updateIn,
} from './ledger.mjs';

const json = o => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 1) }] });
const ref = z.union([z.number().int(), z.string()]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM, 24-hour');
const sum = (l, f) => l.reduce((a, x) => a + f(x), 0);

const filterShape = {
  ids: z.array(z.number().int()).optional().describe('Only these transaction ids'),
  from: date.optional().describe('On or after this date'),
  to: date.optional().describe('On or before this date'),
  accounts: z.array(ref).optional().describe('In any of these accounts (as source or transfer destination)'),
  category: ref.optional().describe('Category or its subcategories, incl. split lines. "Parent › Sub", name or id'),
  payee: ref.optional(),
  no_payee: z.boolean().optional().describe('Only non-transfers without a payee'),
  uncategorized: z.boolean().optional().describe('Only income/expenses that still need a category'),
  kind: z.enum(['expense', 'income', 'transfer', 'not_transfer']).optional(),
  min_amount: z.number().optional().describe('Signed amount >= this (expenses are negative)'),
  max_amount: z.number().optional().describe('Signed amount <= this'),
  min_abs_amount: z.number().optional(),
  max_abs_amount: z.number().optional(),
  text: z.string().optional().describe('Search memo, info, payee name and split memos (case-insensitive)'),
  regex: z.boolean().optional().describe('Treat text as a regular expression'),
  tags: z.array(z.string()).optional().describe('Has any of these tags'),
  payment: z.string().optional(),
  include_hidden_accounts: z.boolean().optional().describe('false leaves out transactions of hidden accounts (default: included)'),
};
const filterSchema = z.object(filterShape);

const splitSchema = z.object({ category: ref, amount: z.number(), memo: z.string().optional() });
const txnShape = {
  date: date.optional().describe('GMT day. Default today (GMT)'),
  time: time.optional().describe('GMT time of day, 24-hour HH:MM. Convert a local time first, and give the GMT day as date. Omit when not known'),
  account: ref.describe('Account the money leaves (negative amount) or enters (positive)'),
  amount: z.number().describe('Major units in the account currency. Negative = expense/out. For transfers, the amount that leaves (sign ignored)'),
  payee: ref.optional().describe('Name or id; a new name creates the payee. Omit to let the memo patterns pick one'),
  category: ref.optional().describe('"Parent › Sub", unique name, or id. Not for transfers or splits'),
  memo: z.string().optional(),
  info: z.string().optional(),
  payment: z.string().optional().describe('None, Cash, Debit card, Credit card, Bank transfer, Electronic payment, ...'),
  tags: z.array(z.string()).optional(),
  transfer_to: ref.optional().describe('Makes this a transfer from `account` into this account'),
  transfer_amount: z.number().optional().describe('What arrives in transfer_to, in its currency. Required when the currencies differ'),
  splits: z.array(splitSchema).optional().describe('Split into several categories; amounts must add up to amount'),
};

// ---- transaction building --------------------------------------------------------------------

/** Turns a transaction input into a DB row plus split rows. `base` is the existing row for updates. */
async function buildTxn(d, input, base) {
  const notes = [];
  const has = k => input[k] !== undefined;
  const acc = has('account') ? resolveAccount(d, input.account) : d.accMap.get(base.account_id);
  if (!acc) throw new Error('account is required');

  let xacc = null;
  if (has('transfer_to')) xacc = input.transfer_to == null || input.transfer_to === '' ? null : resolveAccount(d, input.transfer_to);
  else if (base?.transfer_account_id) xacc = d.accMap.get(base.transfer_account_id);
  if (xacc && xacc.id === acc.id) throw new Error('A transfer needs two different accounts');

  let cents = has('amount') ? toCents(input.amount) : base?.amount_cents;
  if (cents == null) throw new Error('amount is required');
  if (xacc) cents = -Math.abs(cents);

  let xcents = null;
  if (xacc) {
    if (has('transfer_amount') && input.transfer_amount != null) xcents = Math.abs(toCents(input.transfer_amount));
    else if (base?.transfer_account_id === xacc.id && !has('amount')) xcents = base.transfer_amount_cents;
    if (xcents == null && xacc.currency !== acc.currency)
      throw new Error(`${acc.name} is ${acc.currency} and ${xacc.name} is ${xacc.currency}: give transfer_amount`);
  }

  let splits = null; // null = leave existing split lines alone
  let catId = base ? base.category_id : null;
  if (has('splits')) {
    splits = [];
    for (const s of input.splits ?? []) {
      const c = resolveCategory(d, s.category);
      splits.push({ category_id: c.id, amount_cents: toCents(s.amount), memo: s.memo ?? '' });
    }
    if (splits.length) {
      const total = sum(splits, s => s.amount_cents);
      if (total !== cents) throw new Error(`Splits add up to ${fromCents(total)}, not ${fromCents(cents)}`);
      catId = null;
    }
  }
  if (has('category')) {
    catId = input.category == null || input.category === '' ? null : resolveCategory(d, input.category).id;
    if (catId && splits == null && base?.splits.length) splits = [];
  }
  if (xacc) {
    if (catId && has('category')) throw new Error('A transfer has no category');
    catId = null;
    if (splits?.length) throw new Error('A transfer cannot be split');
    if (base?.splits.length) splits = [];
  }
  if (catId && splits == null && base?.splits.length) splits = [];

  let payeeId = base ? base.payee_id : null;
  if (has('payee')) {
    const r = await resolvePayee(d, input.payee, input.create_payee ?? true);
    payeeId = r.payee?.id ?? null;
    if (r.created) notes.push(`Created payee "${r.payee.name}" (id ${r.payee.id})`);
  }

  const row = {
    date: input.date ?? base?.date ?? today(),
    time: has('time') ? input.time : base?.time ?? null,
    account_id: acc.id,
    transfer_account_id: xacc?.id ?? null,
    transfer_amount_cents: xacc ? xcents : null,
    amount_cents: cents,
    category_id: catId,
    payee_id: payeeId,
    memo: has('memo') ? input.memo ?? '' : base?.memo ?? '',
    info: has('info') ? input.info ?? '' : base?.info ?? '',
    payment: has('payment') ? input.payment || 'None' : base?.payment ?? 'None',
    tags: has('tags') ? input.tags ?? [] : base?.tags ?? [],
  };
  if (!xacc && !catId && !(splits?.length || (splits == null && base?.splits.length))) notes.push('No category set: it shows as "needs a category"');
  return { row, splits, notes };
}

async function writeSplits(txnId, splits) {
  if (splits == null) return;
  check(await db.from('transaction_splits').delete().eq('transaction_id', txnId));
  if (!splits.length) return;
  const uid = await owner();
  check(await db.from('transaction_splits').insert(splits.map((s, i) => ({ ...s, transaction_id: txnId, position: i + 1, user_id: uid }))));
}

const sameDay = (a, b, days) => Math.abs(Date.parse(a) - Date.parse(b)) <= days * 86400e3;

// ---- registration ----------------------------------------------------------------------------

export function registerTools(server, who) {
  const tool = (name, description, shape, fn, annotations = {}) =>
    server.registerTool(name, { description, inputSchema: shape, annotations }, async args => {
      const t0 = Date.now();
      try {
        return await fn(args ?? {});
      } finally {
        console.log(`[${who}] ${name} ${Date.now() - t0}ms ${annotations.readOnlyHint ? '' : JSON.stringify(args).slice(0, 300)}`);
      }
    });
  const RO = { readOnlyHint: true };
  const DESTRUCTIVE = { destructiveHint: true };

  // ---- reading -------------------------------------------------------------------------------

  tool('overview',
    'Every account with its balance (own currency and converted), net worth by type and group, expected yearly income from account rates. Start here.',
    {
      as_of: date.optional().describe('Balances on this date (default today; future-dated rows excluded)'),
      currency: z.string().length(3).optional().describe('Currency for totals (default USD)'),
      include_hidden: z.boolean().optional().describe('List hidden accounts too (they always count in totals). Default true'),
    },
    async ({ as_of, currency = 'USD', include_hidden = true }) => {
      const d = await load();
      const r = await rates();
      const conv = converter(r, currency);
      const bal = balances(d, as_of ?? today());
      const unrated = new Set();
      const byType = {}, byGroup = {};
      let net = 0, expected = 0;
      const accounts = [];
      for (const a of [...d.accounts].sort((x, y) => x.sort - y.sort || x.id - y.id)) {
        const b = bal.get(a.id);
        const c = conv(b, a.currency);
        if (c == null) unrated.add(a.currency);
        else {
          net += c;
          byType[a.type] = (byType[a.type] ?? 0) + c;
          const g = a.group_name || '(no group)';
          byGroup[g] = (byGroup[g] ?? 0) + c;
          if (a.rate != null) expected += Math.round((c * a.rate) / 100);
        }
        if (!a.hidden || include_hidden) accounts.push({ ...showAccount(a, b), [`balance_${currency.toUpperCase()}`]: fromCents(c) });
      }
      const m = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fromCents(v)]));
      return json({
        as_of: as_of ?? today(), currency: currency.toUpperCase(), rates_date: r.date,
        net_worth: fromCents(net), by_type: m(byType), by_group: m(byGroup), expected_yearly_income: fromCents(expected),
        unrated_currencies: unrated.size ? [...unrated] : undefined,
        counts: { accounts: d.accounts.length, transactions: d.txns.length, categories: d.cats.length, payees: d.payees.length },
        accounts,
      });
    }, RO);

  tool('list_categories', 'All categories as a tree (top level with subcategories), with ids, type (exp/inc), colour and how many transactions use each.',
    { type: z.enum(['exp', 'inc']).optional() },
    async ({ type }) => {
      const d = await load();
      const uses = new Map();
      for (const t of d.txns) {
        if (t.category_id) uses.set(t.category_id, (uses.get(t.category_id) ?? 0) + 1);
        for (const s of t.splits) uses.set(s.category_id, (uses.get(s.category_id) ?? 0) + 1);
      }
      const tops = d.cats.filter(c => !c.parent_id && (!type || c.type === type)).sort((a, b) => a.name.localeCompare(b.name));
      return json(tops.map(c => ({
        id: c.id, name: c.name, type: c.type, color: c.color ?? undefined, uses: uses.get(c.id) ?? 0,
        subs: d.cats.filter(s => s.parent_id === c.id).sort((a, b) => a.name.localeCompare(b.name)).map(s => ({ id: s.id, name: s.name, uses: uses.get(s.id) ?? 0 })),
      })));
    }, RO);

  tool('list_payees', 'Payees with ids, memo match patterns, transaction count, total and last used date.',
    { query: z.string().optional().describe('Filter by name or pattern (substring)') },
    async ({ query }) => {
      const d = await load();
      const st = new Map();
      for (const t of d.txns) if (t.payee_id) {
        const s = st.get(t.payee_id) ?? { n: 0, last: '' };
        s.n++; if (t.date > s.last) s.last = t.date;
        st.set(t.payee_id, s);
      }
      const q = query?.toLowerCase();
      return json(d.payees
        .filter(p => !q || p.name.toLowerCase().includes(q) || p.match.some(m => m.toLowerCase().includes(q)))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(p => ({ id: p.id, name: p.name, match: p.match.length ? p.match : undefined, uses: st.get(p.id)?.n ?? 0, last_used: st.get(p.id)?.last || undefined })));
    }, RO);

  tool('search_transactions',
    'Find transactions with any combination of filters. Returns the total count, sums per currency and the rows (with names). Use offset/limit to page.',
    { ...filterShape,
      sort: z.enum(['date_desc', 'date_asc', 'amount_asc', 'amount_desc', 'abs_desc', 'id_desc']).optional(),
      limit: z.number().int().min(1).max(2000).optional().describe('Default 100'),
      offset: z.number().int().min(0).optional() },
    async ({ sort, limit = 100, offset = 0, ...f }) => {
      const d = await load();
      const list = sortTxns(filterTxns(d, f), sort);
      const sums = {};
      for (const t of list) {
        const cur = d.accMap.get(t.account_id)?.currency ?? '?';
        const s = (sums[cur] ??= { in: 0, out: 0, net: 0, transfers: 0 });
        if (t.transfer_account_id) s.transfers += t.amount_cents;
        else { s.net += t.amount_cents; if (t.amount_cents > 0) s.in += t.amount_cents; else s.out += t.amount_cents; }
      }
      for (const s of Object.values(sums)) for (const k in s) s[k] = fromCents(s[k]);
      return json({ total: list.length, offset, sums_by_currency: sums, rows: list.slice(offset, offset + limit).map(t => showTxn(d, t)) });
    }, RO);

  tool('get_transactions', 'Full details of transactions by id, including raw ids and created_at.',
    { ids: z.array(z.number().int()).min(1) },
    async ({ ids }) => {
      const d = await load();
      return json(ids.map(id => {
        const t = d.txnMap.get(id);
        return t ? { ...showTxn(d, t), raw: { account_id: t.account_id, transfer_account_id: t.transfer_account_id, payee_id: t.payee_id, category_id: t.category_id, splits: t.splits, created_at: t.created_at } } : { id, error: 'not found' };
      }));
    }, RO);

  tool('account_register', 'One account\'s transactions with the running balance after each (like the app\'s register), newest first.',
    { account: ref, from: date.optional(), to: date.optional(), limit: z.number().int().min(1).max(5000).optional().describe('Default 100') },
    async ({ account, from, to, limit = 100 }) => {
      const d = await load();
      const a = resolveAccount(d, account);
      const rows = sortTxns(d.txns.filter(t => t.account_id === a.id || t.transfer_account_id === a.id), 'date_asc');
      let run = a.opening_cents;
      const out = [];
      for (const t of rows) {
        const amt = amountFor(t, a.id);
        run += amt;
        if ((from && t.date < from) || (to && t.date > to)) continue;
        out.push({ ...showTxn(d, t), amount_here: fromCents(amt), balance: fromCents(run) });
      }
      return json({ account: showAccount(a, balances(d).get(a.id)), opening: fromCents(a.opening_cents), shown: Math.min(limit, out.length), of: out.length, rows: out.reverse().slice(0, limit) });
    }, RO);

  tool('report',
    'Income/expense totals (transfers excluded, splits expanded) converted to one currency, grouped by up to two dimensions, e.g. ["month"], ["category"], ["month","top_category"], ["payee"]. Takes the same filters as search_transactions.',
    { ...filterShape,
      group_by: z.array(z.enum(['category', 'top_category', 'payee', 'account', 'tag', 'day', 'week', 'month', 'quarter', 'year', 'type'])).min(1).max(2),
      currency: z.string().length(3).optional().describe('Default USD (today\'s rates)'),
      top: z.number().int().optional().describe('Keep the largest N groups'),
    },
    async ({ group_by, currency = 'USD', top, ...f }) => {
      const d = await load();
      const r = await rates();
      const conv = converter(r, currency);
      const txns = filterTxns(d, { ...f, kind: f.kind === 'transfer' ? 'transfer' : f.kind });
      let fl = flows(d, txns);
      if (f.category != null) { const fam = d.catFamily(resolveCategory(d, f.category).id); fl = fl.filter(x => fam.has(x.category_id)); }
      if (f.kind === 'expense') fl = fl.filter(x => d.catType(x.category_id) === 'exp' || x.cents < 0);
      if (f.kind === 'income') fl = fl.filter(x => d.catType(x.category_id) === 'inc' || x.cents > 0);
      const isoWeek = s => {
        const dt = new Date(s + 'T00:00:00Z');
        const day = (dt.getUTCDay() + 6) % 7;
        dt.setUTCDate(dt.getUTCDate() - day + 3);
        const y = dt.getUTCFullYear();
        const w = 1 + Math.round((dt - Date.UTC(y, 0, 4)) / 864e5 / 7 - ((new Date(Date.UTC(y, 0, 4)).getUTCDay() + 6) % 7 - 3) / 7);
        return `${y}-W${String(w).padStart(2, '0')}`;
      };
      const key = (dim, x) => {
        switch (dim) {
          case 'category': return d.catLabel(x.category_id) ?? '(no category)';
          case 'top_category': return d.topOf(x.category_id)?.name ?? '(no category)';
          case 'payee': return d.payMap.get(x.payee_id)?.name ?? '(no payee)';
          case 'account': return d.accMap.get(x.account_id)?.name ?? '?';
          case 'tag': return x.tags.length ? x.tags : ['(no tag)'];
          case 'day': return x.date;
          case 'week': return isoWeek(x.date);
          case 'month': return x.date.slice(0, 7);
          case 'quarter': return `${x.date.slice(0, 4)}-Q${Math.ceil(Number(x.date.slice(5, 7)) / 3)}`;
          case 'year': return x.date.slice(0, 4);
          case 'type': return d.catMap.has(x.category_id) ? (d.catType(x.category_id) === 'inc' ? 'income' : 'expense') : (x.cents > 0 ? 'income' : 'expense');
        }
      };
      const groups = new Map();
      let unconverted = 0;
      for (const x of fl) {
        const c = conv(x.cents, d.accMap.get(x.account_id)?.currency);
        if (c == null) { unconverted++; continue; }
        const k1 = [key(group_by[0], x)].flat();
        const k2 = group_by[1] ? [key(group_by[1], x)].flat() : [null];
        for (const a of k1) for (const b of k2) {
          const k = JSON.stringify([a, b]);
          const g = groups.get(k) ?? { [group_by[0]]: a, ...(group_by[1] ? { [group_by[1]]: b } : {}), income: 0, expense: 0, net: 0, count: 0, _ids: new Set() };
          if (c > 0) g.income += c; else g.expense -= c;
          g.net += c;
          g._ids.add(x.id);
          groups.set(k, g);
        }
      }
      const timeDims = ['day', 'week', 'month', 'quarter', 'year'];
      let rows = [...groups.values()].map(({ _ids, ...g }) => ({ ...g, count: _ids.size, income: fromCents(g.income), expense: fromCents(g.expense), net: fromCents(g.net) }));
      if (timeDims.includes(group_by[0])) rows.sort((a, b) => String(a[group_by[0]]).localeCompare(String(b[group_by[0]])) || Math.abs(b.net) - Math.abs(a.net));
      else rows.sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
      if (top) rows = rows.slice(0, top);
      const tot = { income: sum(rows, g => g.income), expense: sum(rows, g => g.expense) };
      return json({
        currency: currency.toUpperCase(), rates_date: r.date, from: f.from, to: f.to,
        totals: { income: +tot.income.toFixed(2), expense: +tot.expense.toFixed(2), net: +(tot.income - tot.expense).toFixed(2) },
        skipped_no_rate: unconverted || undefined, rows,
      });
    }, RO);

  tool('net_worth_history', 'Net worth (and per account type, optionally per account) at the end of each month/quarter/year, in one currency at today\'s rates.',
    { from: date, to: date.optional(), interval: z.enum(['month', 'quarter', 'year']).optional(), currency: z.string().length(3).optional(), per_account: z.boolean().optional() },
    async ({ from, to = today(), interval = 'month', currency = 'USD', per_account }) => {
      const d = await load();
      const conv = converter(await rates(), currency);
      const step = { month: 1, quarter: 3, year: 12 }[interval];
      const points = [];
      let dt = new Date(from.slice(0, 7) + '-01T00:00:00Z');
      for (let i = 0; i < 1000; i++) {
        const end = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + step, 0)).toISOString().slice(0, 10);
        const asOf = end > to ? to : end;
        const bal = balances(d, asOf);
        const p = { date: asOf, net_worth: 0, by_type: {} };
        if (per_account) p.accounts = {};
        for (const a of d.accounts) {
          const c = conv(bal.get(a.id), a.currency) ?? 0;
          p.net_worth += c;
          p.by_type[a.type] = (p.by_type[a.type] ?? 0) + c;
          if (per_account && c) p.accounts[a.name] = fromCents(c);
        }
        p.net_worth = fromCents(p.net_worth);
        for (const k in p.by_type) p.by_type[k] = fromCents(p.by_type[k]);
        points.push(p);
        if (asOf >= to) break;
        dt = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + step, 1));
      }
      return json({ currency: currency.toUpperCase(), points });
    }, RO);

  tool('find_duplicates', 'Groups of transactions in the same account with the same amount within N days — likely double entries (e.g. SMS sync + statement import).',
    { from: date.optional(), to: date.optional(), days: z.number().int().min(0).max(30).optional().describe('Default 3'), accounts: z.array(ref).optional(), same_memo: z.boolean().optional() },
    async ({ days = 3, same_memo, ...f }) => {
      const d = await load();
      const list = sortTxns(filterTxns(d, f), 'date_asc');
      const byKey = new Map();
      for (const t of list) {
        const k = `${t.account_id}|${t.amount_cents}|${same_memo ? t.memo.toLowerCase() : ''}`;
        (byKey.get(k) ?? byKey.set(k, []).get(k)).push(t);
      }
      const groups = [];
      for (const l of byKey.values()) {
        let cur = [l[0]];
        for (let i = 1; i < l.length; i++) {
          if (sameDay(cur[cur.length - 1].date, l[i].date, days)) cur.push(l[i]);
          else { if (cur.length > 1) groups.push(cur); cur = [l[i]]; }
        }
        if (cur.length > 1) groups.push(cur);
      }
      return json({ groups: groups.length, rows: groups.map(g => g.map(t => showTxn(d, t))) });
    }, RO);

  tool('exchange_rates', 'Today\'s exchange rates (the same free source the app uses) and optional conversion.',
    { currencies: z.array(z.string().length(3)).optional().describe('Show these (default: currencies of your accounts)'), base: z.string().length(3).optional().describe('Default USD'),
      convert: z.object({ amount: z.number(), from: z.string().length(3), to: z.string().length(3) }).optional() },
    async ({ currencies, base = 'USD', convert }) => {
      const r = await rates();
      const d = currencies ? null : await load();
      const list = (currencies ?? [...new Set(d.accounts.map(a => a.currency))]).map(c => c.toUpperCase());
      const B = base.toUpperCase();
      const out = { date: r.date, base: B, rates: Object.fromEntries(list.map(c => [c, r.perUsd[c] && r.perUsd[B] ? +(r.perUsd[c] / r.perUsd[B]).toPrecision(8) : null])) };
      if (convert) {
        const c = converter(r, convert.to)(toCents(convert.amount), convert.from.toUpperCase());
        out.converted = { ...convert, result: fromCents(c) };
      }
      return json(out);
    }, RO);

  // ---- transactions: writing ------------------------------------------------------------------

  tool('create_transactions',
    'Add one or many transactions (expenses, income, transfers, splits). Payee names that do not exist are created. Without a payee, the memo patterns assign one.',
    { transactions: z.array(z.object({ ...txnShape, create_payee: z.boolean().optional() })).min(1).max(1000),
      skip_duplicates: z.boolean().optional().describe('Skip rows that match an existing one (same account, amount, and date within 3 days)'),
      dry_run: z.boolean().optional().describe('Validate and show what would be written, write nothing') },
    async ({ transactions, skip_duplicates, dry_run }) => {
      const d = await load();
      const uid = await owner();
      const built = [], skipped = [], notes = [];
      for (const [i, input] of transactions.entries()) {
        try {
          const b = await buildTxn(d, input, null);
          if (skip_duplicates) {
            const dup = d.txns.find(t => t.account_id === b.row.account_id && t.amount_cents === b.row.amount_cents && sameDay(t.date, b.row.date, 3));
            if (dup) { skipped.push({ index: i, duplicate_of: showTxn(d, dup) }); continue; }
          }
          built.push({ i, ...b });
          notes.push(...b.notes.map(n => `#${i}: ${n}`));
        } catch (e) { throw new Error(`Transaction #${i}: ${e.message}`); }
      }
      if (dry_run) return json({ dry_run: true, would_create: built.map(b => showTxn(d, { ...b.row, id: null, splits: b.splits ?? [] })), skipped, notes });
      const created = [];
      for (let k = 0; k < built.length; k += 200) {
        const chunk = built.slice(k, k + 200);
        const rows = check(await db.from('transactions').insert(chunk.map(b => ({ ...b.row, user_id: uid }))).select('id'));
        for (const [j, r] of rows.entries()) { created.push(r.id); await writeSplits(r.id, chunk[j].splits); }
      }
      const d2 = await load();
      return json({ created: created.length, skipped, notes: notes.length ? notes : undefined, rows: created.map(id => showTxn(d2, d2.txnMap.get(id))) });
    });

  tool('update_transaction',
    'Change any fields of one transaction; only the fields you give change. Set category or time to null to clear it, splits to [] to un-split, transfer_to to null to turn a transfer into a normal row.',
    { id: z.number().int(), ...Object.fromEntries(Object.entries(txnShape).map(([k, v]) => [k, v.optional().nullable()])), create_payee: z.boolean().optional() },
    async ({ id, ...patch }) => {
      const d = await load();
      const base = d.txnMap.get(id);
      if (!base) throw new Error(`No transaction ${id}`);
      for (const k of Object.keys(patch)) if (patch[k] === undefined) delete patch[k];
      const { row, splits, notes } = await buildTxn(d, patch, base);
      check(await db.from('transactions').update(row).eq('id', id));
      await writeSplits(id, splits);
      const d2 = await load();
      return json({ before: showTxn(d, base), after: showTxn(d2, d2.txnMap.get(id)), notes: notes.length ? notes : undefined });
    });

  tool('bulk_update_transactions',
    'Apply one change to every transaction matching a filter (or a list of ids): set category/payee/payment/date/time/account/memo/info, add/remove/replace tags, or find-and-replace in memos. Use dry_run first to see what matches.',
    { filter: filterSchema.describe('Same filters as search_transactions; at least one is required'),
      set: z.object({
        category: ref.nullable().optional(), payee: ref.nullable().optional(), payment: z.string().optional(),
        date: date.optional(), time: time.nullable().optional(), account: ref.optional(), memo: z.string().optional(), info: z.string().optional(),
        tags: z.array(z.string()).optional(), add_tags: z.array(z.string()).optional(), remove_tags: z.array(z.string()).optional(),
        memo_replace: z.object({ find: z.string(), replace: z.string(), regex: z.boolean().optional() }).optional(),
        create_payee: z.boolean().optional(),
      }),
      dry_run: z.boolean().optional() },
    async ({ filter, set, dry_run }) => {
      if (!Object.values(filter).some(v => v !== undefined && !(Array.isArray(v) && !v.length))) throw new Error('Give at least one filter');
      const d = await load();
      const list = filterTxns(d, filter);
      const patch = {};
      const notes = [];
      if (set.category !== undefined) {
        patch.category_id = set.category == null ? null : resolveCategory(d, set.category).id;
        if (patch.category_id && list.some(t => t.transfer_account_id)) throw new Error('Filter matches transfers, which cannot have a category; add kind: "not_transfer"');
      }
      if (set.payee !== undefined) {
        const r = await resolvePayee(d, set.payee, set.create_payee ?? true);
        patch.payee_id = r.payee?.id ?? null;
        if (r.created) notes.push(`Created payee "${r.payee.name}"`);
      }
      if (set.payment !== undefined) patch.payment = set.payment || 'None';
      if (set.date !== undefined) patch.date = set.date;
      if (set.time !== undefined) patch.time = set.time;
      if (set.account !== undefined) patch.account_id = resolveAccount(d, set.account).id;
      if (set.memo !== undefined) patch.memo = set.memo;
      if (set.info !== undefined) patch.info = set.info;
      if (set.tags !== undefined) patch.tags = set.tags;
      if (patch.account_id && list.some(t => t.transfer_account_id === patch.account_id)) throw new Error('Moving would make a transfer go into its own account');

      const perRow = set.add_tags || set.remove_tags || set.memo_replace;
      const changes = list.map(t => {
        const p = { ...patch };
        if (set.add_tags || set.remove_tags) {
          const rm = new Set((set.remove_tags ?? []).map(x => x.toLowerCase()));
          const tags = (p.tags ?? t.tags).filter(x => !rm.has(x.toLowerCase()));
          for (const x of set.add_tags ?? []) if (!tags.some(y => y.toLowerCase() === x.toLowerCase())) tags.push(x);
          p.tags = tags;
        }
        if (set.memo_replace) {
          const { find, replace, regex } = set.memo_replace;
          const re = regex ? new RegExp(find, 'gi') : new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
          p.memo = (p.memo ?? t.memo).replace(re, replace);
        }
        return { t, p };
      });
      if (dry_run) return json({ dry_run: true, matches: list.length, patch, notes, sample: changes.slice(0, 50).map(({ t, p }) => ({ before: showTxn(d, t), after: showTxn(d, { ...t, ...p }) })) });
      if (!list.length) return json({ updated: 0 });
      // Setting a category on a split row clears its split lines.
      if (patch.category_id) {
        const split = list.filter(t => t.splits.length).map(t => t.id);
        if (split.length) await deleteIn('transaction_splits', split, 'transaction_id');
      }
      if (!perRow) await updateIn('transactions', list.map(t => t.id), patch);
      else {
        const byPatch = new Map();
        for (const { t, p } of changes) { const k = JSON.stringify(p); (byPatch.get(k) ?? byPatch.set(k, { p, ids: [] }).get(k)).ids.push(t.id); }
        for (const { p, ids } of byPatch.values()) await updateIn('transactions', ids, p);
      }
      return json({ updated: list.length, patch, notes: notes.length ? notes : undefined });
    });

  tool('delete_transactions', 'Delete transactions matching a filter or ids (split lines go with them). Permanent: run with dry_run first.',
    { filter: filterSchema, dry_run: z.boolean().optional() },
    async ({ filter, dry_run }) => {
      if (!Object.values(filter).some(v => v !== undefined && !(Array.isArray(v) && !v.length))) throw new Error('Give at least one filter');
      const d = await load();
      const list = sortTxns(filterTxns(d, filter), 'date_asc');
      if (dry_run || !list.length) return json({ dry_run: !!dry_run, matches: list.length, rows: list.slice(0, 100).map(t => showTxn(d, t)) });
      await deleteIn('transactions', list.map(t => t.id));
      return json({ deleted: list.length, rows: list.map(t => showTxn(d, t)) });
    }, DESTRUCTIVE);

  tool('set_account_balance', 'Make an account show a given balance on a date by adding an adjustment transaction for the difference (reconcile with a bank statement).',
    { account: ref, balance: z.number().describe('Target balance in the account currency'), date: date.optional(), category: ref.optional(), memo: z.string().optional(), dry_run: z.boolean().optional() },
    async ({ account, balance, date: dt = today(), category, memo = 'Balance adjustment', dry_run }) => {
      const d = await load();
      const a = resolveAccount(d, account);
      const cur = balances(d, dt).get(a.id);
      const diff = toCents(balance) - cur;
      if (!diff) return json({ account: a.name, balance: fromCents(cur), note: 'Already at that balance' });
      const row = { user_id: await owner(), date: dt, account_id: a.id, amount_cents: diff, memo, category_id: category ? resolveCategory(d, category).id : null, payee_id: null, tags: [], info: '', payment: 'None' };
      if (dry_run) return json({ dry_run: true, account: a.name, current: fromCents(cur), target: balance, adjustment: fromCents(diff) });
      const r = check(await db.from('transactions').insert(row).select('id').single());
      return json({ account: a.name, was: fromCents(cur), now: balance, adjustment: fromCents(diff), transaction_id: r.id });
    });

  // ---- accounts --------------------------------------------------------------------------------

  const accountShape = {
    name: z.string().min(1), type: z.enum(ACCOUNT_TYPES), currency: z.string().length(3).optional().describe('ISO code, default USD'),
    group: z.string().optional(), opening: z.number().optional().describe('Opening balance'), hidden: z.boolean().optional(),
    tags: z.array(z.string()).optional(), rate: z.number().nullable().optional().describe('Annual % (interest / growth)'), sort: z.number().int().optional(),
  };
  const accountRow = a => {
    const r = {};
    if (a.name !== undefined) r.name = a.name.trim();
    if (a.type !== undefined) r.type = a.type;
    if (a.currency !== undefined) r.currency = a.currency.toUpperCase();
    if (a.group !== undefined) r.group_name = a.group;
    if (a.opening !== undefined) r.opening_cents = toCents(a.opening);
    if (a.hidden !== undefined) r.hidden = a.hidden;
    if (a.tags !== undefined) r.tags = a.tags;
    if (a.rate !== undefined) r.rate = a.rate;
    if (a.sort !== undefined) r.sort = a.sort;
    return r;
  };

  tool('create_account', 'Add an account.', accountShape, async a => {
    const row = check(await db.from('accounts').insert({ currency: 'USD', ...accountRow(a), user_id: await owner() }).select().single());
    return json({ created: { ...row, opening: fromCents(row.opening_cents) } });
  });

  tool('update_account', 'Change any fields of an account (rename, type, group, opening balance, hide, tags, rate, sort order, even currency — amounts are not converted).',
    { account: ref, ...Object.fromEntries(Object.entries(accountShape).map(([k, v]) => [k, v.optional()])) },
    async ({ account, ...patch }) => {
      const d = await load();
      const a = resolveAccount(d, account);
      check(await db.from('accounts').update(accountRow(patch)).eq('id', a.id));
      const d2 = await load();
      return json({ before: showAccount(a), after: showAccount(d2.accMap.get(a.id), balances(d2).get(a.id)) });
    });

  tool('delete_account', 'Delete an account. Refuses while it has transactions unless move_to (moves them) or delete_transactions is given.',
    { account: ref, move_to: ref.optional(), delete_transactions: z.boolean().optional(), dry_run: z.boolean().optional() },
    async ({ account, move_to, delete_transactions, dry_run }) => {
      const d = await load();
      const a = resolveAccount(d, account);
      const own = d.txns.filter(t => t.account_id === a.id), inbound = d.txns.filter(t => t.transfer_account_id === a.id);
      const to = move_to ? resolveAccount(d, move_to) : null;
      if ((own.length || inbound.length) && !to && !delete_transactions)
        throw new Error(`${a.name} has ${own.length + inbound.length} transactions: pass move_to or delete_transactions`);
      if (dry_run) return json({ dry_run: true, account: showAccount(a), transactions: own.length, transfers_in: inbound.length, action: to ? `move to ${to.name}` : delete_transactions ? 'delete them' : 'none' });
      if (to) {
        const clash = [...own.filter(t => t.transfer_account_id === to.id), ...inbound.filter(t => t.account_id === to.id)].map(t => t.id);
        if (clash.length) await deleteIn('transactions', clash);
        await updateIn('transactions', own.filter(t => !clash.includes(t.id)).map(t => t.id), { account_id: to.id });
        await updateIn('transactions', inbound.filter(t => !clash.includes(t.id)).map(t => t.id), { transfer_account_id: to.id });
      } else if (delete_transactions) await deleteIn('transactions', [...own, ...inbound].map(t => t.id));
      check(await db.from('accounts').delete().eq('id', a.id));
      return json({ deleted: showAccount(a), moved: to ? own.length + inbound.length : 0, deleted_transactions: to ? 0 : own.length + inbound.length });
    }, DESTRUCTIVE);

  // ---- categories ------------------------------------------------------------------------------

  tool('create_category', 'Add a category, or a subcategory with parent. Subcategories take the parent\'s type.',
    { name: z.string().min(1), type: z.enum(['exp', 'inc']).optional().describe('Default exp; ignored with parent'), parent: ref.optional(), color: z.string().optional() },
    async ({ name, type = 'exp', parent, color }) => {
      const d = await load();
      const p = parent ? resolveCategory(d, parent) : null;
      if (p?.parent_id) throw new Error('Only two levels: the parent must be a top-level category');
      const row = check(await db.from('categories').insert({ user_id: await owner(), name: name.trim(), type: p ? p.type : type, parent_id: p?.id ?? null, color: color ?? null }).select().single());
      return json({ created: row });
    });

  tool('update_category', 'Rename, recolour, change type, or move a category (parent null = make it top level). A top-level type change also applies to its subcategories.',
    { category: ref, name: z.string().optional(), type: z.enum(['exp', 'inc']).optional(), parent: ref.nullable().optional(), color: z.string().nullable().optional() },
    async ({ category, name, type, parent, color }) => {
      const d = await load();
      const c = resolveCategory(d, category);
      const patch = {};
      if (name !== undefined) patch.name = name.trim();
      if (color !== undefined) patch.color = color;
      if (parent !== undefined) {
        const p = parent == null ? null : resolveCategory(d, parent);
        if (p && (p.parent_id || p.id === c.id)) throw new Error('Parent must be another top-level category');
        if (p && d.cats.some(x => x.parent_id === c.id)) throw new Error('This category has subcategories, so it cannot become one');
        patch.parent_id = p?.id ?? null;
        if (p) patch.type = p.type;
      }
      if (type !== undefined && !patch.parent_id) patch.type = type;
      check(await db.from('categories').update(patch).eq('id', c.id));
      if (patch.type && !(patch.parent_id ?? c.parent_id)) check(await db.from('categories').update({ type: patch.type }).eq('parent_id', c.id));
      const d2 = await load();
      return json({ before: { ...c, label: d.catLabel(c.id) }, after: { ...d2.catMap.get(c.id), label: d2.catLabel(c.id) } });
    });

  tool('delete_category', 'Delete a category. If it is used (by transactions, split lines or subcategories), give reassign_to to move everything there first (this is how to merge categories).',
    { category: ref, reassign_to: ref.optional(), dry_run: z.boolean().optional() },
    async ({ category, reassign_to, dry_run }) => {
      const d = await load();
      const c = resolveCategory(d, category);
      const to = reassign_to ? resolveCategory(d, reassign_to) : null;
      if (to?.id === c.id) throw new Error('reassign_to is the same category');
      const txns = d.txns.filter(t => t.category_id === c.id).map(t => t.id);
      const splits = d.txns.filter(t => t.splits.some(s => s.category_id === c.id)).map(t => t.id);
      const subs = d.cats.filter(x => x.parent_id === c.id);
      if ((txns.length || splits.length || subs.length) && !to)
        throw new Error(`${d.catLabel(c.id)} is used by ${txns.length} transactions, ${splits.length} split transactions and ${subs.length} subcategories: give reassign_to`);
      if (subs.length && to?.parent_id) throw new Error('It has subcategories, so reassign_to must be a top-level category');
      if (dry_run) return json({ dry_run: true, category: d.catLabel(c.id), transactions: txns.length, split_transactions: splits.length, subcategories: subs.map(s => s.name), to: to && d.catLabel(to.id) });
      if (to) {
        await updateIn('transactions', txns, { category_id: to.id });
        for (let i = 0; i < splits.length; i += 200) check(await db.from('transaction_splits').update({ category_id: to.id }).eq('category_id', c.id).in('transaction_id', splits.slice(i, i + 200)));
        if (subs.length) await updateIn('categories', subs.map(s => s.id), { parent_id: to.id, type: to.type });
      }
      check(await db.from('categories').delete().eq('id', c.id));
      return json({ deleted: d.catLabel(c.id), moved_transactions: txns.length, moved_split_transactions: splits.length, moved_subcategories: subs.length, to: to && d.catLabel(to.id) });
    }, DESTRUCTIVE);

  // ---- payees ----------------------------------------------------------------------------------

  tool('create_payee', 'Add a payee with optional memo match patterns (whole words, any case; longest match wins).',
    { name: z.string().min(1), match: z.array(z.string()).optional() },
    async ({ name, match = [] }) => json({ created: check(await db.from('payees').insert({ user_id: await owner(), name: name.trim(), match }).select().single()) }));

  tool('update_payee', 'Rename a payee or change its memo match patterns (replace, add or remove). Patterns only apply to new rows; run apply_payee_match for old ones.',
    { payee: ref, name: z.string().optional(), match: z.array(z.string()).optional(), add_match: z.array(z.string()).optional(), remove_match: z.array(z.string()).optional() },
    async ({ payee, name, match, add_match, remove_match }) => {
      const d = await load();
      const { payee: p } = await resolvePayee(d, payee, false);
      const patch = {};
      if (name !== undefined) patch.name = name.trim();
      if (match || add_match || remove_match) {
        const rm = new Set((remove_match ?? []).map(x => x.toLowerCase()));
        const m = (match ?? p.match).filter(x => !rm.has(x.toLowerCase()));
        for (const x of add_match ?? []) if (!m.some(y => y.toLowerCase() === x.toLowerCase())) m.push(x);
        patch.match = m;
      }
      const row = check(await db.from('payees').update(patch).eq('id', p.id).select().single());
      return json({ before: p, after: row });
    });

  tool('delete_payee', 'Delete a payee. With reassign_to its transactions move to that payee and its match patterns are merged in (how to merge payees); otherwise its transactions are left without a payee.',
    { payee: ref, reassign_to: ref.optional(), dry_run: z.boolean().optional() },
    async ({ payee, reassign_to, dry_run }) => {
      const d = await load();
      const { payee: p } = await resolvePayee(d, payee, false);
      const to = reassign_to ? (await resolvePayee(d, reassign_to, false)).payee : null;
      if (to?.id === p.id) throw new Error('reassign_to is the same payee');
      const ids = d.txns.filter(t => t.payee_id === p.id).map(t => t.id);
      if (dry_run) return json({ dry_run: true, payee: p, transactions: ids.length, to });
      await updateIn('transactions', ids, { payee_id: to?.id ?? null });
      if (to && p.match.length) {
        const m = [...to.match];
        for (const x of p.match) if (!m.some(y => y.toLowerCase() === x.toLowerCase())) m.push(x);
        check(await db.from('payees').update({ match: m }).eq('id', to.id));
      }
      check(await db.from('payees').delete().eq('id', p.id));
      return json({ deleted: p.name, moved_transactions: to ? ids.length : 0, cleared_transactions: to ? 0 : ids.length, to: to?.name });
    }, DESTRUCTIVE);

  tool('apply_payee_match', 'Give transactions the payee their memo matches (same rules as the app\'s "Assign payees"). By default only rows without a payee; overwrite also re-assigns rows that have a different one.',
    { ...filterShape, overwrite: z.boolean().optional(), dry_run: z.boolean().optional() },
    async ({ overwrite, dry_run, ...f }) => {
      const d = await load();
      const list = filterTxns(d, f).filter(t => !t.transfer_account_id && t.memo && (overwrite || !t.payee_id));
      const changes = [];
      for (const t of list) {
        const p = bestPayee(d, t.memo);
        if (p && p.id !== t.payee_id) changes.push({ t, p });
      }
      if (dry_run) return json({ dry_run: true, would_assign: changes.length, sample: changes.slice(0, 100).map(({ t, p }) => ({ id: t.id, date: t.date, memo: t.memo, from: d.payMap.get(t.payee_id)?.name ?? null, to: p.name })) });
      const byPayee = new Map();
      for (const { t, p } of changes) (byPayee.get(p.id) ?? byPayee.set(p.id, []).get(p.id)).push(t.id);
      for (const [pid, ids] of byPayee) await updateIn('transactions', ids, { payee_id: pid });
      return json({ assigned: changes.length, by_payee: Object.fromEntries([...byPayee].map(([pid, ids]) => [d.payMap.get(pid).name, ids.length])) });
    });

  // ---- raw access ------------------------------------------------------------------------------

  tool('run_sql',
    'Run any SQL on the ledger database as postgres (SELECT, INSERT/UPDATE/DELETE ... RETURNING, DDL). Rows come back as JSON. Money columns are integer cents. Tables: accounts, categories, payees, transactions, transaction_splits (all public schema, each with user_id). Be careful: no undo.',
    { query: z.string().min(1), max_rows: z.number().int().optional().describe('Default 500') },
    async ({ query, max_rows = 500 }) => {
      const res = await db.rpc('mcp_exec_sql', { q: query });
      if (res.error?.code === 'PGRST202' || /mcp_exec_sql/.test(res.error?.message ?? '') && /find|exist/.test(res.error?.message ?? ''))
        throw new Error('run_sql is not installed: apply supabase/migrations/0012_mcp_exec_sql.sql to the database first');
      const data = check(res);
      if (Array.isArray(data)) return json({ rows: data.length, truncated: data.length > max_rows || undefined, data: data.slice(0, max_rows) });
      return json(data);
    }, DESTRUCTIVE);

  tool('table_rows', 'Raw rows from any ledger table through the REST API, with optional equality filters — for when the other tools do not cover something and run_sql is not installed.',
    { table: z.enum(['accounts', 'categories', 'payees', 'transactions', 'transaction_splits']), eq: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
      order: z.string().optional(), limit: z.number().int().max(5000).optional() },
    async ({ table, eq = {}, order = 'id', limit = 200 }) => {
      let q = db.from(table).select('*');
      for (const [k, v] of Object.entries(eq)) q = v === null ? q.is(k, null) : q.eq(k, v);
      const desc = order.startsWith('-');
      return json(check(await q.order(desc ? order.slice(1) : order, { ascending: !desc }).limit(limit)));
    }, RO);

  tool('write_rows', 'Raw insert / update / delete on any ledger table through the REST API (bypasses all checks). update and delete need at least one eq filter. Inserts get user_id automatically.',
    { table: z.enum(['accounts', 'categories', 'payees', 'transactions', 'transaction_splits']), op: z.enum(['insert', 'update', 'delete']),
      rows: z.array(z.record(z.string(), z.any())).optional().describe('For insert'), set: z.record(z.string(), z.any()).optional().describe('For update'),
      eq: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(), in_ids: z.array(z.number().int()).optional() },
    async ({ table, op, rows, set, eq = {}, in_ids }) => {
      if (op === 'insert') {
        const uid = await owner();
        return json({ inserted: check(await db.from(table).insert((rows ?? []).map(r => ({ user_id: uid, ...r }))).select()) });
      }
      if (!Object.keys(eq).length && !in_ids?.length) throw new Error('Give eq or in_ids');
      let q = op === 'update' ? db.from(table).update(set ?? {}) : db.from(table).delete();
      for (const [k, v] of Object.entries(eq)) q = q.eq(k, v);
      if (in_ids?.length) q = q.in('id', in_ids);
      const out = check(await q.select());
      return json({ [op === 'update' ? 'updated' : 'deleted']: out.length, rows: out.slice(0, 200) });
    }, DESTRUCTIVE);
}
