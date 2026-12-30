// All Supabase reads and writes. The app loads the whole (single-user) data set
// into one cached query; every write invalidates it, and transaction writes update it optimistically first.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from './supabase';
import { STARTER_CATEGORIES } from '../lib/types';
import { matchPayee } from '../lib/ledger';
import { errorMessage } from '../lib/format';
import { toast as sonner } from 'sonner';
import type { Account, AccountType, CatType, Category, LedgerData, Payee, Txn } from '../lib/types';

export const LEDGER_KEY = ['ledger'] as const;

const PAGE = 1000; // PostgREST's default max rows per request

type Page<T> = PromiseLike<{ data: T[] | null; error: unknown; count?: number | null }>;

/**
 * Every row, PAGE at a time. The first request also counts the rows, so the
 * other pages are fetched in parallel rather than one after another.
 */
async function fetchAll<T>(page: (from: number, to: number, count: boolean) => Page<T>): Promise<T[]> {
  const get = async (from: number, count = false) => {
    const res = await page(from, from + PAGE - 1, count);
    if (res.error) throw res.error;
    return { rows: res.data ?? [], count: res.count ?? null };
  };
  const first = await get(0, true);
  const out = [...first.rows];
  if (first.rows.length < PAGE) return out;

  const starts: number[] = [];
  for (let from = PAGE; from < (first.count ?? 0); from += PAGE) starts.push(from);
  for (const p of await Promise.all(starts.map(from => get(from)))) out.push(...p.rows);

  // Rows added since the count (or no count at all): carry on one page at a time.
  for (let from = PAGE * (starts.length + 1); out.length === from; from += PAGE) {
    out.push(...(await get(from)).rows);
  }
  return out;
}

interface AccountRow { id: number; name: string; type: AccountType; group_name: string; opening_cents: number; sort: number; currency: string; hidden: boolean; tags: string[] | null; rate: number | string | null }
interface CategoryRow { id: number; name: string; parent_id: number | null; type: CatType; color: string | null }
interface PayeeRow { id: number; name: string; match: string[] | null }
interface SplitRow { position: number; category_id: number; memo: string; amount_cents: number }
interface TxnRow {
  id: number; date: string; time: string | null; account_id: number; transfer_account_id: number | null; amount_cents: number;
  transfer_amount_cents: number | null;
  payment: string; info: string; payee_id: number | null; category_id: number | null; memo: string;
  tags: string[]; transaction_splits: SplitRow[];
}

const countIf = (count: boolean) => (count ? { count: 'exact' as const } : undefined);

export async function fetchLedger(): Promise<LedgerData> {
  // Without a session, row level security returns no rows, which would replace the cached
  // ledger with an empty one. getSession() also waits for an expired token to be refreshed.
  const { data: auth } = await supabase.auth.getSession();
  if (!auth.session) throw new Error('Not signed in');
  const [accounts, cats, payees, txns] = await Promise.all([
    fetchAll<AccountRow>((a, b, n) => supabase.from('accounts').select('id,name,type,group_name,opening_cents,sort,currency,hidden,tags,rate', countIf(n)).order('sort').order('id').range(a, b)),
    fetchAll<CategoryRow>((a, b, n) => supabase.from('categories').select('id,name,parent_id,type,color', countIf(n)).order('id').range(a, b)),
    fetchAll<PayeeRow>((a, b, n) => supabase.from('payees').select('id,name,match', countIf(n)).order('id').range(a, b)),
    fetchAll<TxnRow>((a, b, n) =>
      supabase.from('transactions')
        .select('id,date,time,account_id,transfer_account_id,amount_cents,transfer_amount_cents,payment,info,payee_id,category_id,memo,tags,transaction_splits(position,category_id,memo,amount_cents)', countIf(n))
        .order('id').range(a, b)),
  ]);
  return {
    accounts: accounts.map((r): Account => ({
      id: r.id, name: r.name, type: r.type, group: r.group_name, opening: Number(r.opening_cents), sort: r.sort, currency: r.currency, hidden: !!r.hidden, tags: r.tags ?? [], rate: r.rate == null ? null : Number(r.rate),
    })),
    cats: cats.map((r): Category => ({ id: r.id, name: r.name, parent: r.parent_id ?? 0, type: r.type, color: r.color })),
    payees: payees.map((r): Payee => ({ id: r.id, name: r.name, match: r.match ?? [] })),
    txns: txns.map((r): Txn => ({
      id: r.id, date: r.date, time: r.time?.slice(0, 5) ?? null, acc: r.account_id, xfer: r.transfer_account_id ?? 0, amount: Number(r.amount_cents),
      xamt: r.transfer_amount_cents == null ? null : Number(r.transfer_amount_cents),
      pay: r.payment, info: r.info, payee: r.payee_id ?? 0, cat: r.category_id ?? 0, memo: r.memo,
      tags: r.tags ?? [],
      splits: r.transaction_splits?.length
        ? [...r.transaction_splits].sort((x, y) => x.position - y.position)
            .map(s => ({ cat: s.category_id, memo: s.memo, amount: Number(s.amount_cents) }))
        : null,
    })),
  };
}

const check = <T extends { error: unknown }>(res: T) => {
  if (res.error) throw res.error;
  return res;
};

export interface TxnPayload {
  id: number | null;
  date: string;
  time: string | null;
  account_id: number;
  transfer_account_id: number | null;
  amount_cents: number;
  transfer_amount_cents: number | null;
  payment: string;
  info: string;
  payee_id: number | null;
  category_id: number | null;
  memo: string;
  tags: string[];
  splits: { category_id: number; memo: string; amount_cents: number }[];
}

/** The save payload that recreates `t` as it is now; without `keepId` it comes back as a new transaction. */
export const txnPayload = (t: Txn, keepId: boolean): TxnPayload => ({
  id: keepId ? t.id : null,
  date: t.date,
  time: t.time ?? null,
  account_id: t.acc,
  transfer_account_id: t.xfer || null,
  amount_cents: t.amount,
  transfer_amount_cents: t.xamt,
  payment: t.pay,
  info: t.info,
  payee_id: t.payee || null,
  category_id: t.splits ? null : t.cat || null,
  memo: t.memo,
  tags: t.tags,
  splits: (t.splits ?? []).map(s => ({ category_id: s.cat, memo: s.memo, amount_cents: s.amount })),
});

export const api = {
  saveTxn: async (p: TxnPayload) => check(await supabase.rpc('save_transaction', { p })).data as number,
  deleteTxn: async (id: number) => void check(await supabase.from('transactions').delete().eq('id', id)),
  /** Put transactions back as they were: edited ones in place, deleted ones (`keepId` false) as new rows. For Undo. */
  restoreTxns: async ({ txns, keepId }: { txns: Txn[]; keepId: boolean }) => {
    for (const t of txns) check(await supabase.rpc('save_transaction', { p: txnPayload(t, keepId) }));
  },
  /** Bulk edits. Split lines are deleted with their transaction. */
  deleteTxns: async (ids: number[]) => void check(await supabase.from('transactions').delete().in('id', ids)),
  updateTxns: async ({ ids, patch }: { ids: number[]; patch: { category_id?: number; payee_id?: number | null; payment?: string } }) =>
    void check(await supabase.from('transactions').update(patch).in('id', ids)),
  /** Set tags on many transactions, one request per distinct resulting tag list. */
  setTxnTags: async (changes: { ids: number[]; tags: string[] }[]) => {
    for (const c of changes) check(await supabase.from('transactions').update({ tags: c.tags }).in('id', c.ids));
  },

  addAccount: async (a: Omit<Account, 'id' | 'sort' | 'hidden'>) =>
    void check(await supabase.from('accounts').insert({
      name: a.name, type: a.type, group_name: a.group, opening_cents: a.opening, currency: a.currency, tags: a.tags, rate: a.rate,
    })),
  setAccountHidden: async ({ id, hidden }: { id: number; hidden: boolean }) =>
    void check(await supabase.from('accounts').update({ hidden }).eq('id', id)),
  updateAccount: async (a: { id: number; name: string; type: AccountType; group: string; opening: number; hidden: boolean; tags: string[]; rate: number | null }) =>
    void check(await supabase.from('accounts').update({
      name: a.name, type: a.type, group_name: a.group, opening_cents: a.opening, hidden: a.hidden, tags: a.tags, rate: a.rate,
    }).eq('id', a.id)),
  /** One change applied to several accounts at once. Currency is deliberately not editable. */
  updateAccounts: async ({ ids, patch }: { ids: number[]; patch: { hidden?: boolean; type?: AccountType; group?: string } }) => {
    const { group, ...rest } = patch;
    check(await supabase.from('accounts').update(group === undefined ? rest : { ...rest, group_name: group }).in('id', ids));
  },

  addCategory: async (c: { name: string; parent: number; type: CatType; color: string | null }) =>
    void check(await supabase.from('categories').insert({ name: c.name, parent_id: c.parent || null, type: c.type, color: c.color })),
  /** Rename or move a category; a top-level category's subcategories take its type with it. */
  updateCategory: async (c: { id: number; name: string; parent: number; type: CatType; color: string | null }) => {
    check(await supabase.from('categories').update({ name: c.name, parent_id: c.parent || null, type: c.type, color: c.color }).eq('id', c.id));
    if (!c.parent) check(await supabase.from('categories').update({ type: c.type }).eq('parent_id', c.id));
  },
  deleteCategory: async (id: number) => void check(await supabase.from('categories').delete().eq('id', id)),

  addPayee: async (p: { name: string; match: string[] }) => void check(await supabase.from('payees').insert({ name: p.name, match: p.match })),
  updatePayee: async ({ id, ...patch }: { id: number; name?: string; match?: string[] }) =>
    void check(await supabase.from('payees').update(patch).eq('id', id)),
  /** Give existing transactions without a payee the one their memo matches; returns how many. */
  applyPayeeMatch: async () => check(await supabase.rpc('apply_payee_match')).data as number,
  deletePayee: async (id: number) => void check(await supabase.from('payees').delete().eq('id', id)),

  seedCategories: async () => {
    const { data } = check(await supabase.from('categories')
      .insert(STARTER_CATEGORIES.map(c => ({ name: c.name, type: c.type, color: c.color })))
      .select('id,name'));
    const ids = new Map((data ?? []).map(r => [r.name as string, r.id as number]));
    const subs = STARTER_CATEGORIES.flatMap(c => c.subs.map(name => ({ name, type: c.type, parent_id: ids.get(c.name) })));
    check(await supabase.from('categories').insert(subs));
  },
};

let tempId = 0;
/** A temporary id for a transaction that isn't saved yet; negative, so it never clashes with a real one. */
const nextTempId = () => --tempId;

/** The cached transaction a save payload produces. `old` is the row being edited, if any. */
function txnFromPayload(p: TxnPayload, id: number, payees: Payee[], old?: Txn): Txn {
  let payee = p.payee_id ?? 0;
  // The database trigger fills in a missing payee from the memo on insert, and on update when the memo changed.
  if (!payee && !p.transfer_account_id && p.memo && (!old || old.memo !== p.memo)) payee = matchPayee(payees, p.memo);
  return {
    id, date: p.date, time: p.time, acc: p.account_id, xfer: p.transfer_account_id ?? 0, amount: p.amount_cents, xamt: p.transfer_amount_cents,
    pay: p.payment, info: p.info, payee, cat: p.category_id ?? 0, memo: p.memo, tags: p.tags,
    splits: p.splits.length ? p.splits.map(s => ({ cat: s.category_id, memo: s.memo, amount: s.amount_cents })) : null,
  };
}

const mapTxns = (d: LedgerData, ids: number[], f: (t: Txn) => Txn): LedgerData => {
  const set = new Set(ids);
  return { ...d, txns: d.txns.map(t => (set.has(t.id) ? f(t) : t)) };
};

/**
 * How each transaction write changes the cached ledger, applied before the server answers so the UI
 * (balances, lists, stats, all worked out from the cache) updates at once. The refetch afterwards replaces it.
 */
export const optimistic = {
  saveTxn: (d: LedgerData, p: TxnPayload): LedgerData => {
    if (p.id) return { ...d, txns: d.txns.map(t => (t.id === p.id ? txnFromPayload(p, t.id, d.payees, t) : t)) };
    return { ...d, txns: [...d.txns, txnFromPayload(p, nextTempId(), d.payees)] };
  },
  deleteTxn: (d: LedgerData, id: number): LedgerData => ({ ...d, txns: d.txns.filter(t => t.id !== id) }),
  deleteTxns: (d: LedgerData, ids: number[]): LedgerData => {
    const set = new Set(ids);
    return { ...d, txns: d.txns.filter(t => !set.has(t.id)) };
  },
  updateTxns: (d: LedgerData, { ids, patch }: Parameters<typeof api.updateTxns>[0]): LedgerData => mapTxns(d, ids, t => ({
    ...t,
    ...(patch.category_id !== undefined && { cat: patch.category_id }),
    ...(patch.payee_id !== undefined && { payee: patch.payee_id ?? 0 }),
    ...(patch.payment !== undefined && { pay: patch.payment }),
  })),
  setTxnTags: (d: LedgerData, changes: Parameters<typeof api.setTxnTags>[0]): LedgerData =>
    changes.reduce((acc, c) => mapTxns(acc, c.ids, t => ({ ...t, tags: c.tags })), d),
};

/**
 * A mutation that refreshes the ledger when it settles. With `apply`, the change is made to the cached
 * ledger straight away (optimistic update): the UI doesn't wait for the server, a failure puts the cache
 * back and shows the error as a toast, and the refetch afterwards brings in the server's version.
 */
export function useLedgerMutation<A, R>(fn: (arg: A) => Promise<R>, apply?: (d: LedgerData, arg: A) => LedgerData) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: LEDGER_KEY,
    mutationFn: fn,
    onMutate: async (arg: A) => {
      if (!apply) return undefined;
      // A refetch already on its way would overwrite the change with data from before it.
      await qc.cancelQueries({ queryKey: LEDGER_KEY });
      const before = qc.getQueryData<LedgerData>(LEDGER_KEY);
      if (before) qc.setQueryData<LedgerData>(LEDGER_KEY, apply(before, arg));
      return { before };
    },
    onError: (e, _arg, ctx) => {
      if (!apply) return;
      // Undo the optimistic change. With other writes still in flight the refetch after the last one fixes it
      // instead, so their changes don't vanish meanwhile.
      if (ctx?.before && qc.isMutating({ mutationKey: LEDGER_KEY }) === 1) qc.setQueryData(LEDGER_KEY, ctx.before);
      sonner(`Couldn't save: ${errorMessage(e)}`, { duration: 8000 });
    },
    // Refresh in the background, once the last of several quick writes is done, so an early refetch
    // doesn't briefly undo the optimistic changes of writes still in flight.
    onSettled: () => {
      if (qc.isMutating({ mutationKey: LEDGER_KEY }) === 1) void qc.invalidateQueries({ queryKey: LEDGER_KEY });
    },
  });
}
