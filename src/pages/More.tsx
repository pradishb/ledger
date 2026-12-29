import { Link } from 'react-router';
import { useLedger } from '../data/context';
import { displayMode } from '../lib/installed';
import { Header, Seg, UserRow } from '../components/common';

declare const __BUILD__: { commit: string; time: string };

/** Which build this device is running, plus the screen facts needed to debug phone layout from a screenshot. */
function Version() {
  const built = new Date(__BUILD__.time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <div className="muted" style={{ padding: '0 6px', fontSize: 12, textAlign: 'center' }}>
      <div>Version {__BUILD__.commit} · {built}</div>
      <div>{displayMode()} · view {innerWidth}×{innerHeight} · screen {screen.width}×{screen.height}</div>
    </div>
  );
}

/** Phone-only overflow menu for the pages that don't fit in the tab bar. */
export function More() {
  const { theme, setTheme } = useLedger();
  return (
    <>
      <Header title="More" />
      <div className="content">
        <div className="stack">
          <div className="panel more-list">
            <Link to="/trend">Trend over time</Link>
            <Link to="/categories">Categories & payees</Link>
            <Link to="/import">Import</Link>
          </div>
          <div className="panel" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <span className="muted">Appearance</span>
            <Seg className="md" value={theme} onChange={setTheme} options={[['light', 'Light'], ['dark', 'Dark']] as const} />
          </div>
          <div className="panel" style={{ padding: 6 }}><UserRow /></div>
          <Version />
        </div>
      </div>
    </>
  );
}
