import { useState, type CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router';
import { useLedger } from '../data/context';
import { api, useLedgerMutation } from '../data/api';
import { Bar, Chevron, Dot, Header, Money, Panel, RangePicker, Seg, useOpenGroups, useRange } from '../components/common';
import { MissingCategories, missingCategory } from '../components/MissingCategories';
import { ChartIE, SizedBox } from '../components/Charts';
import { accountGroups, balColor, expectedTotal, flows, sumType, type GroupBy } from '../lib/ledger';
import { autoUnit, buckets, longDate, rangeDates, rangeName, unitFits, UNIT_NAME, UNITS, type Unit } from '../lib/dates';
import { errorMessage, fmt, fmt0 } from '../lib/format';
import { rankColor } from '../lib/types';
import { txnsLink } from '../lib/links';

export function Overview() {
  const { data, idx, bal, today, netWorth, online, toast } = useLedger();
  const navigate = useNavigate();
  const { isOpen, toggle } = useOpenGroups();
  const [groupBy, setGroupBy] = useGroupBy();
  const seed = useLedgerMutation(api.seedCategories);

  const [range, setRange] = useRange('overview', 'l30');
  const [rFrom, rTo] = rangeDates(range, today);
  const rl = rangeName(range);
  const fl30 = flows(data.txns, rFrom, rTo, idx);
  const inc = sumType(fl30, 'inc', idx), exp = sumType(fl30, 'exp', idx);
  const assets = data.accounts.reduce((a, x) => a + Math.max(0, idx.toDisp(x.id, bal.get(x.id) ?? 0)), 0);

  // Balance × rate over every account with a rate: interest paid, and value gained by gold or property.
  const expected = expectedTotal(data.accounts, bal, idx);
  const rated = data.accounts.filter(a => a.rate != null).length;

  const kpis = [
    { label: 'Net worth', value: fmt(netWorth, idx.disp), sub: idx.unrated.length
      ? `${idx.unrated.join(', ')} left out: no exchange rate`
      : `${fmt0(assets, idx.disp)} assets · ${fmt0(assets - netWorth, idx.disp)} owed`, color: 'var(--ink)' },
    { label: `Income · ${rl}`, value: fmt(inc, idx.disp), sub: 'Transfers excluded', color: 'var(--inc)' },
    { label: `Spending · ${rl}`, value: fmt(exp, idx.disp), sub: `${fl30.filter(f => idx.catType(f.cat) === 'exp').length} entries`, color: 'var(--out)' },
    { label: `Saved · ${rl}`, value: fmt(inc - exp, idx.disp), sub: inc ? `${Math.round(((inc - exp) / inc) * 100)}% of income` : '—', color: balColor(inc - exp) },
    ...(rated ? [{ label: 'Expected per year', value: fmt(expected, idx.disp),
      sub: `${fmt0(Math.round(expected / 12), idx.disp)} a month · ${rated} account${rated === 1 ? '' : 's'} with a rate`, color: balColor(expected) }] : []),
  ];

  // Each panel has its own range; new ones start from the cards' range.
  const [sRange, setSRange] = useRange('overview.spend', range);
  const [sFrom, sTo] = rangeDates(sRange, today);
  const sFl = flows(data.txns, sFrom, sTo, idx);
  const sExp = sumType(sFl, 'exp', idx);
  const byTop = new Map<number, number>();
  for (const f of sFl) {
    if (idx.catType(f.cat) !== 'exp') continue;
    const tp = idx.topOf(f.cat);
    if (tp) byTop.set(tp.id, (byTop.get(tp.id) ?? 0) - f.amount);
  }
  const spend = [...byTop].map(([id, val]) => ({ c: idx.catMap.get(id)!, val })).filter(x => x.val > 0).sort((a, b) => b.val - a.val);
  const spendMax = spend[0]?.val || 1;
  // Size the amount column to the longest amount, so big values never run into the percentage.
  const amtW = Math.max(0, ...spend.map(x => fmt(x.val, idx.disp).length));

  // Chart its own range, by the chosen unit; open-ended ranges stop where the transactions do.
  const [cRange, setCRange] = useRange('overview.chart', range);
  const [unit, setUnit] = useUnit();
  const [crFrom, crTo] = rangeDates(cRange, today);
  let first = today, last = today;
  for (const t of data.txns) { if (t.date < first) first = t.date; if (t.date > last) last = t.date; }
  let cFrom = crFrom < first ? first : crFrom, cTo = crTo > last ? last : crTo;
  if (cFrom > cTo) [cFrom, cTo] = [crFrom, crTo];
  // The bar size: the one picked, or the one that suits the range (also when the pick is too fine
  // for it, say daily over ten years). Choosing a new range goes back to the one that suits it.
  const shownUnit: Unit = unit && unitFits(cFrom, cTo, unit) ? unit : autoUnit(cFrom, cTo);
  const chart = buckets(cFrom, cTo, shownUnit);
  const months = chart.list.map(m => {
    const fl = flows(data.txns, m.from, m.to, idx);
    return { ...m, inc: sumType(fl, 'inc', idx), exp: sumType(fl, 'exp', idx) };
  });

  // Biggest first, compared in the display currency; accounts with no rate go last.
  const dispBal = (id: number) => idx.convert(bal.get(id) ?? 0, idx.accCur(id), idx.disp) ?? -Infinity;
  // Balances in another currency show it on a second line; then every row keeps room for one, so all rows are the same height.
  const twoLines = data.accounts.some(a => !a.hidden && a.currency !== idx.disp);
  const groupRows = (list: typeof data.accounts) => [...list].sort((x, y) => dispBal(y.id) - dispBal(x.id) || x.sort - y.sort).map(a => {
    const b = bal.get(a.id) ?? 0;
    return (
      <tr className="clickable" key={a.id} onClick={() => navigate(`/transactions?account=${a.id}`)}>
        <td style={{ paddingLeft: 28 }}>
          {a.name}
          {a.rate != null && <span className="tag" title="Rate per year">{a.rate}%</span>}
          {a.tags.map(t => <span className="tag" key={t}>{t}</span>)}
        </td>
        <td className="num" style={{ color: balColor(b) }}><Money cents={b} cur={idx.accCur(a.id)} reserve={twoLines} noRate="No rate, not in totals" /></td>
        <td />
      </tr>
    );
  });

  // A group's share: of everything you own if it's positive, of everything you owe if negative,
  // so each side adds up to 100% and debts don't skew the assets.
  const groups = accountGroups(data.accounts.filter(a => !a.hidden), bal, idx, groupBy).sort((x, y) => y.balance - x.balance);
  const owned = groups.reduce((t, g) => t + Math.max(0, g.balance), 0);
  const owed = groups.reduce((t, g) => t + Math.max(0, -g.balance), 0);
  const share = (b: number) => {
    const base = b >= 0 ? owned : owed;
    return base ? Math.round((Math.abs(b) / base) * 100) : 0;
  };

  const missing = missingCategory(data.txns, idx).length;
  const [asking, setAsking] = useState(false);

  const needsSetup = !data.accounts.length || !data.cats.length;

  return (
    <>
      <Header title="Overview" subtitle={longDate(today)} />
      <div className="content">
        <div className="stack dash">
          {needsSetup && (
            <div className="panel onboard">
              <b>Welcome to Ledger</b>
              {!data.cats.length && (
                <>
                  <p>Start with a standard set of income and expense categories. You can rename or delete them later.</p>
                  <button className="btn-primary" disabled={seed.isPending || !online}
                    onClick={() => seed.mutate(undefined, { onSuccess: () => toast('Starter categories added'), onError: e => toast(errorMessage(e)) })}>
                    Add starter categories
                  </button>
                </>
              )}
              {!data.accounts.length && (
                <>
                  <p>Add your bank accounts, cards and cash with their opening balances.</p>
                  <Link className="btn" to="/accounts" style={{ display: 'inline-flex', alignItems: 'center', textDecoration: 'none' }}>Add an account</Link>
                </>
              )}
            </div>
          )}

          {missing > 0 && data.cats.length > 0 && (
            <button type="button" className="missing-cats" onClick={() => setAsking(true)}>
              <span className="n">{missing}</span>
              <span className="grow">{missing === 1 ? 'transaction needs' : 'transactions need'} a category</span>
              <span className="go">Sort {missing === 1 ? 'it' : 'them'} out<Chevron open={false} /></span>
            </button>
          )}
          {asking && <MissingCategories onClose={() => setAsking(false)} />}

          <div className="toolbar"><RangePicker compact value={range} onChange={setRange} /></div>

          <div className="kpis" style={{ '--kpis': kpis.length } as CSSProperties}>
            {kpis.map(k => (
              <div className="kpi" key={k.label}>
                <div className="l">{k.label}</div>
                <div className="v" style={{ color: k.color }}>{k.value}</div>
                <div className="s">{k.sub}</div>
              </div>
            ))}
          </div>

          <div className="dash3">
            <Panel title="Accounts" action={
              <div className="panel-tools">
                <Seg value={groupBy} onChange={setGroupBy} options={[['type', 'Type'], ['group', 'Group']] as const} />
              </div>
            }>
              <div className="panel-body">
              <table className="tbl">
                <tbody>
                  {groups.map(g => [
                    <tr className="group toggle" key={g.key} onClick={() => toggle(g.key)} aria-expanded={isOpen(g.key)}>
                      <td style={{ fontWeight: 600, color: 'var(--ink2)', fontSize: 11.5 }}>
                        <Chevron open={isOpen(g.key)} />{g.label} <span className="muted" style={{ fontWeight: 400 }}>· {g.accounts.length}</span>
                      </td>
                      <td className="num" style={{ fontWeight: 600, color: balColor(g.balance) }}><Money cents={g.balance} cur={idx.disp} reserve={twoLines} /></td>
                      <td className="num muted grp-pct" title={g.balance >= 0 ? 'Share of what you own' : 'Share of what you owe'}>
                        {g.balance ? `${share(g.balance)}%` : ''}
                      </td>
                    </tr>,
                    ...(isOpen(g.key) ? groupRows(g.accounts) : []),
                  ])}
                </tbody>
              </table>
              {!data.accounts.length && <div className="empty">No accounts yet.</div>}
              </div>
            </Panel>

            <Panel title="Spendings" action={
              <div className="panel-tools">
                <span className="font-mono text-[13px] font-medium" style={{ color: 'var(--out)' }} title="Total spending in this period">{fmt(sExp, idx.disp)}</span>
                <RangePicker compact alignRight value={sRange} onChange={setSRange} />
              </div>
            }>
              <div className="panel-body" style={{ '--amt-w': `${amtW + 1}ch` } as CSSProperties}>
                {spend.map((x, i) => (
                  <div className="spend-row clickable" key={x.c.id} title={`Show ${x.c.name} transactions`}
                    onClick={() => navigate(txnsLink({ category: x.c.id, from: sFrom, to: sTo }))}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <Dot color={rankColor(i)} />
                      <span className="ell">{x.c.name}</span>
                    </div>
                    <Bar width={(x.val / spendMax) * 100} color={rankColor(i)} />
                    <div className="r mono" style={{ fontSize: 12 }}>{fmt(x.val, idx.disp)}</div>
                    <div className="r mono muted" style={{ fontSize: 11.5 }}>{sExp ? Math.round((x.val / sExp) * 100) : 0}%</div>
                  </div>
                ))}
                {!spend.length && <div className="empty">No spending in this period.</div>}
              </div>
            </Panel>

            <Panel title="Income and expenses" action={
              <div className="panel-tools">
                <select className="select sm" value={shownUnit} onChange={e => setUnit(e.target.value as Unit)} title="One bar per">
                  {UNITS.map(u => (
                    <option key={u} value={u} disabled={!unitFits(cFrom, cTo, u)}>{UNIT_NAME[u]}</option>
                  ))}
                </select>
                <RangePicker compact alignRight value={cRange} onChange={r => { setCRange(r); setUnit(null); }} />
              </div>
            }>
              <div className="legend chart-legend">
                <span><Dot color="var(--acc)" />Income</span>
                <span><Dot color="var(--exp)" />Expenses</span>
              </div>
              <SizedBox style={{ padding: '10px 10px 6px', minHeight: 260 }}>{(w, h) => <ChartIE months={months} w={w} h={h}
                onBar={(i, kind) => navigate(txnsLink({ kind, from: months[i].from, to: months[i].to }))} />}</SizedBox>
            </Panel>
          </div>
        </div>
      </div>
    </>
  );
}

const UNIT_KEY = 'ledger.unit.overview';

/** The chart's bar size picked by hand, remembered per device; null follows the range. */
function useUnit() {
  const [u, setU] = useState<Unit | null>(() => {
    try { const v = localStorage.getItem(UNIT_KEY); return v && (UNITS as string[]).includes(v) ? (v as Unit) : null; } catch { return null; }
  });
  const set = (v: Unit | null) => {
    setU(v);
    try { if (v) localStorage.setItem(UNIT_KEY, v); else localStorage.removeItem(UNIT_KEY); } catch { /* storage unavailable */ }
  };
  return [u, set] as const;
}

const GROUP_BY_KEY = 'ledger.overview.groupBy';

/** How the Overview groups accounts, remembered per device. */
function useGroupBy() {
  const [g, setG] = useState<GroupBy>(() => {
    try { return localStorage.getItem(GROUP_BY_KEY) === 'group' ? 'group' : 'type'; } catch { return 'type'; }
  });
  const set = (v: GroupBy) => {
    setG(v);
    try { localStorage.setItem(GROUP_BY_KEY, v); } catch { /* storage unavailable */ }
  };
  return [g, set] as const;
}
