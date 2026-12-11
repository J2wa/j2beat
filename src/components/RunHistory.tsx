import { useEffect, useState } from 'react';
import type { RunHistoryPage } from '../../shared/runHistory';
import { BatchExportButton } from './BatchExport';
import { Button } from './BrandSystem';
import { CacheInformation } from './MusicCachePanel';

const money = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD', minimumFractionDigits:4, maximumFractionDigits:6});

export function RunHistory({admin, onExport}: {admin: boolean; onExport: (account?: string) => void}) {
  const [query, setQuery] = useState('');
  const [account, setAccount] = useState('');
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<RunHistoryPage | null>(null);
  const [error, setError] = useState('');
  const cursor = pages.at(-1);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({view: 'history'});
    if (admin && account) params.set('account', account);
    if (cursor) params.set('cursor', cursor);
    setError(''); setData(null);
    async function load() {
      try {
        const response = await fetch('/api/runs?' + params, {signal:controller.signal});
        const result = await response.json();
        if (!response.ok) throw Error(result.error || 'Could not load annotation history.');
        if (!controller.signal.aborted) setData(result);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not load annotation history.');
      }
    }
    void load();
    return () => controller.abort();
  }, [account, admin, cursor, retry]);

  return <section className="team-library-section" aria-label="Annotation run history">
    <div className="team-library-header"><div><h3>{admin ? 'Admin song database' : 'My annotation runs'}</h3>
      <p className="field-hint">Estimated model cost in USD for the original annotation. Excludes later edits and separate provider fees.</p></div>
      <BatchExportButton onClick={() => onExport(account || undefined)} />
      {admin && <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
        e.preventDefault(); setAccount(query.trim()); setPages([null]); setRetry(n => n + 1);
      }}><label>Account<input value={query} onChange={e => setQuery(e.target.value)} placeholder="Exact sign-in name" maxLength={80}/></label><Button type="submit">Filter</Button></form>}
    </div>
    {error ? <div role="alert">{error} <Button onClick={() => setRetry(n => n + 1)}>Retry</Button></div> :
      !data ? <p role="status">Loading annotation history…</p> :
      !data.rows.length ? <p>No annotations found for this account or page.</p> :
      <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>
        {['Song','Account','Run date','Mode','Status','Est. cost (USD)'].map(label => <th className="p-2" scope="col" key={label}>{label}</th>)}
      </tr></thead><tbody>{data.rows.map(row => <tr key={row.id} className="border-t border-border-dim">
        <td className="p-2">{row.trackName}</td><td className="p-2">{row.account || (row.finalizedBy ? 'Creator not recorded' : 'Not recorded')}
          {row.finalizedBy && row.finalizedBy !== row.account && <small className="block">Finalized by {row.finalizedBy}</small>}</td>
        <td className="p-2">{new Date(row.createdAt).toLocaleString()}</td><td className="p-2">{row.mode?.toUpperCase() || '—'}</td>
        <td className="p-2">{row.finalized ? 'Finalized' : 'Draft'}{row.cache && <CacheInformation report={row.cache} />}</td>
        <td className="p-2 tabular-nums">{row.estimatedCostUsd == null ? 'Not recorded' : money.format(row.estimatedCostUsd)}{row.partialCost && row.estimatedCostUsd != null && ' (partial)'}</td>
      </tr>)}</tbody></table></div>}
    {(pages.length > 1 || data?.next) && <div className="archive-actions">
      <Button disabled={pages.length < 2} onClick={() => setPages(p => p.slice(0,-1))}>Previous</Button>
      <Button disabled={!data?.next} onClick={() => data?.next && setPages(p => [...p,data.next])}>Next</Button>
    </div>}
  </section>;
}
