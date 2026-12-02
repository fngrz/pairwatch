import { useEffect, useState } from 'react';
import { TopBar } from './components/TopBar';
import { DashboardTab } from './tabs/Dashboard';
import { MethodologyTab } from './tabs/Methodology';

export type Tab = 'dashboard' | 'methodology';
/** the tab lives in the URL hash, so the methodology has a link of its own. */
const tabOf = (hash: string): Tab => (hash === '#methodology' ? 'methodology' : 'dashboard');

export function App() {
  const [tab, setTab] = useState<Tab>(tabOf(window.location.hash));
  useEffect(() => {
    const onHash = () => setTab(tabOf(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return (
    <div>
      <TopBar tab={tab} />
      {/* the dashboard stays mounted: its filters and slider survive a visit to the other tab */}
      <div hidden={tab !== 'dashboard'}><DashboardTab /></div>
      {tab === 'methodology' && <MethodologyTab />}
    </div>
  );
}
