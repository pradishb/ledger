import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { CircleCheckIcon } from 'lucide-react';
import { useLedger } from '../data/context';
import { api, optimistic, useLedgerMutation } from '../data/api';
import { fdate } from '../lib/dates';
import { guessCategories } from '../lib/guess';
import { needsCategory, sortTxnsAsc, type Index } from '../lib/ledger';
import type { Txn } from '../lib/types';
import { Bar, moneyText, SheetDialog } from './common';
import { SearchSelect, catOpts } from './SearchSelect';
import { When } from './When';

/** Transactions that need a category, newest first (without ones the server hasn't saved yet). */
export const missingCategory = (txns: Txn[], idx: Index) =>
  txns.filter(t => t.id > 0 && needsCategory(t, idx)).sort((a, b) => sortTxnsAsc(b, a));

/** Taps closer together than this are one double tap, which mustn't answer the next question too. */
const DOUBLE_TAP = 350;

/** Asks for the category of each transaction that has none, one at a time, with guesses from past ones. */
export function MissingCategories({ onClose }: { onClose: () => void }) {
  const { data, idx, today, online } = useLedger();
  const save = useLedgerMutation(api.updateTxns, optimistic.updateTxns);
  // The questions are fixed when it opens, so answers and refreshes don't shuffle them.
  const [queue, setQueue] = useState(() => missingCategory(data.txns, idx).map(t => t.id));
  const [pos, setPos] = useState(0);
  const lastAnswer = useRef(0);

  const byId = useMemo(() => new Map(data.txns.map(t => [t.id, t])), [data]);
  // One deleted meanwhile (on another device) is passed over.
  let at = pos;
  while (at < queue.length && !byId.has(queue[at])) at++;
  const t = byId.get(queue[at]);
  const guesses = useMemo(() => (t ? guessCategories(t, data.txns, idx) : []), [t, data, idx]);

  // Keep the page's N shortcut (new transaction) from opening a second dialog over this one.
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    if (e.key.toLowerCase() === 'n') e.stopPropagation();
    const g = guesses[Number(e.key) - 1];
    if (g && !e.repeat) { e.preventDefault(); answer(g.cat); }
  };

  function answer(cat: number) {
    if (!t || !online || Date.now() - lastAnswer.current < DOUBLE_TAP) return;
    lastAnswer.current = Date.now();
    // Shown at once; a failed save is undone and reported, and then counts as still missing at the end.
    if (t.cat !== cat) save.mutate({ ids: [t.id], patch: { category_id: cat } });
    setPos(at + 1);
  }

  if (!t) {
    const left = missingCategory(data.txns, idx);
    return (
      <SheetDialog title="Missing categories" onClose={onClose} width={460} foot={<>
        <div className="spacer" />
        {left.length > 0 && <button type="button" className="btn" onClick={() => { setQueue(left.map(x => x.id)); setPos(0); }}>Go through them</button>}
        <button type="button" className="btn-primary" onClick={onClose} autoFocus>Done</button>
      </>}>
        <div className="ask-end" role="status">
          {left.length ? (
            <>
              <b>{left.length} still without a category</b>
              <span>You can come back to {left.length === 1 ? 'it' : 'them'} from the Overview any time.</span>
            </>
          ) : (
            <>
              <CircleCheckIcon className="ask-check" aria-hidden="true" />
              <b>All done!</b>
              <span>Every transaction has a category.</span>
            </>
          )}
        </div>
      </SheetDialog>
    );
  }

  const payee = idx.payMap.get(t.payee)?.name;
  const money = moneyText(idx, t.amount, idx.accCur(t.acc));
  // The likely kind first; money in can also be a refund of an expense, and the other way round.
  const kinds = t.amount < 0 ? (['exp', 'inc'] as const) : (['inc', 'exp'] as const);
  const options = kinds.flatMap(k => catOpts(idx, k, k === 'exp' ? 'Expense' : 'Income'));
  const picked = idx.catMap.has(t.cat) ? t.cat : 0;

  return (
    <SheetDialog title="Missing categories" onClose={onClose} width={460}
      head={<span className="text-xs text-muted-foreground">{at + 1} of {queue.length}</span>}
      foot={<>
        {at > 0 && <button type="button" className="btn" onClick={() => setPos(at - 1)}>Back</button>}
        <div className="spacer" />
        <button type="button" className="btn" onClick={() => setPos(at + 1)}>Skip</button>
      </>}>
      <Bar width={(at / queue.length) * 100} color="var(--acc)" height={3} />
      {/* Keyed, so each question starts fresh with its best guess focused: Enter accepts it. */}
      <div className="ask" key={t.id} onKeyDown={onKeyDown}>
        <div className="ask-txn">
          <b>{t.memo || payee || 'No memo'}</b>
          <span className="ask-amt" style={{ color: t.amount > 0 ? 'var(--inc)' : 'var(--out)' }}>{money.main}</span>
          <span className="ask-sub">
            <When date={t.date} time={t.time} today={today} /> · {idx.accMap.get(t.acc)?.name}
            {t.memo && payee && ` · ${payee}`}{money.sub && ` · ${money.sub}`}
          </span>
        </div>
        <div className="ask-q">What was this for?</div>
        {guesses.map((g, i) => (
          <button type="button" key={g.cat} className={`ask-opt${i ? '' : ' best'}${picked === g.cat ? ' picked' : ''}`}
            autoFocus={!i} disabled={!online} onClick={() => answer(g.cat)}>
            <span className="ask-name">{idx.catLabel(g.cat)}{picked === g.cat && ' ✓'}</span>
            <span className="ask-why">{g.like ? `Like ${g.like.memo || idx.payMap.get(g.like.payee)?.name} · ${fdate(g.like.date, today)}` : 'One you use often'}</span>
            <span className="kbd hide-m">{i + 1}</span>
          </button>
        ))}
        <SearchSelect value={picked ? String(picked) : ''} placeholder={guesses.length ? 'Something else…' : 'Choose a category…'} ariaLabel="Category"
          className="ask-other" disabled={!online} onChange={v => v && answer(+v)} options={options} />
        {!online && <div className="err">You're offline. Changes can't be saved until you reconnect.</div>}
      </div>
    </SheetDialog>
  );
}
