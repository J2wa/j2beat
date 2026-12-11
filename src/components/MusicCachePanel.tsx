import { useState } from 'react';
import type { CacheReport, MusicCacheAdmin, MusicCacheSettings } from '../../shared/musicCache';
import { Button } from './BrandSystem';

export const cacheStatusLabels: Record<CacheReport['status'],string> = {
  fresh:'New audio · Full analysis', miss:'Cache miss · Fresh analysis', hit:'Cache hit',
  partial:'Reused evidence · Targeted processing', bypassed:'Fresh processing', unavailable:'Cache unavailable · Normal processing',
};

const dollars = (value: number) => new Intl.NumberFormat(undefined, {style:'currency',currency:'USD',maximumFractionDigits:6}).format(value);
const volume = (bytes: number) => new Intl.NumberFormat(undefined,{maximumFractionDigits:2}).format(bytes / 1_000_000) + ' MB';
const labels = {evidence_days:'Listening and revision retention (days)',research_days:'Verified research retention (days)',result_days:'Completed result retention (days)',budget_bytes:'Storage budget (MB)'} as const;

export function CacheInformation({report}: {report:CacheReport}) {
  return <details className="analysis-options">
    <summary>Cache information · {cacheStatusLabels[report.status]}</summary>
    <div className="settings-options">
      {report.originalAt && <p>Original record {new Date(report.originalAt).toLocaleString()}</p>}
      {report.reused.length > 0 && <p>Reused {report.reused.join(', ').toLowerCase()}</p>}
      {report.regenerated.length > 0 && <p>Regenerated {report.regenerated.join(', ').toLowerCase()}</p>}
      <p>{(report.durationMs/1000).toFixed(1)} s · {report.modelCalls} model calls · {report.audioRequests} audio operations · {report.searchRequests} Google Search requests</p>
      <p>{report.uncachedInputTokens.toLocaleString()} uncached input · {report.cachedInputTokens.toLocaleString()} cached input · {report.outputTokens.toLocaleString()} output tokens</p>
      <p>Model cost {dollars(report.generationUsd)}{report.partialUsage ? ' (partial usage)' : ''}</p>
      {report.searchUsd != null && <p>Estimated search cost {dollars(report.searchUsd)}</p>}
      {report.avoidedUsd != null && <p>Estimated model cost avoided {dollars(report.avoidedUsd)}</p>}
      {report.storageUsd != null && <p>Estimated remaining cache storage cost {dollars(report.storageUsd)}</p>}
      {report.bytes != null && <p>Cache entry {Number(report.bytes/1000).toFixed(1)} KB</p>}
      {report.expiresAt && <p>Expires {new Date(report.expiresAt).toLocaleString()}</p>}
    </div>
  </details>;
}

export function AdminMusicCache() {
  const [data,setData] = useState<MusicCacheAdmin | null>(null);
  const [settings,setSettings] = useState<MusicCacheSettings | null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [confirmSong,setConfirmSong] = useState<string | null>(null);
  async function load(change?: object) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/runs?view=cache',change ? {
        method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(change),
      } : {});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load music cache settings.');
      setData(result); setSettings(result.settings); setConfirmSong(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not load music cache settings.'); }
    finally { setBusy(false); }
  }
  return <section className="admin-paid-panel" aria-label="Annotation cache administration">
    <div className="admin-paid-copy">
      <h2>Annotation cache</h2>
      {!data && <Button disabled={busy} onClick={()=>void load()}>{busy ? 'Loading…' : 'Load cache settings'}</Button>}
      {error && <p role="alert">{error}</p>}
      {data && settings && <>
        <p>{data.stats.items} entries · {volume(data.stats.budgetedBytes)} of {volume(settings.budget_bytes)} budgeted</p>
        <p>Live rows {volume(data.stats.liveRowBytes)} · Physical table and indexes {volume(data.stats.relationBytes)}</p>
        <form onSubmit={event=>{event.preventDefault();void load({action:'settings',...settings});}}>
          <fieldset disabled={busy}>
            <label className="toggle-row"><span>Enable persistent reuse</span><input type="checkbox" checked={settings.enabled} onChange={e=>setSettings({...settings,enabled:e.target.checked})}/></label>
            <div className="admin-key-form">
              {Object.entries(labels).map(([id,label])=>{
                const key=id as keyof typeof labels;
                const budget=key==='budget_bytes';
                return <label key={id} className="admin-key-field">{label}
                  <input required type="number" min={1} max={budget?10000:key==='research_days'?90:365} step={1}
                    value={budget?settings[key]/1_000_000:settings[key]}
                    onChange={e=>setSettings({...settings,[key]:Number(e.target.value)*(budget?1_000_000:1)})}/>
                </label>;
              })}
            </div>
            <div className="guidance-actions">
              <Button type="submit">Save cache settings</Button>
              <Button type="button" onClick={()=>void load({action:'cleanup'})}>Clear expired cache</Button>
              <Button type="button" onClick={()=>void load()}>Refresh statistics</Button>
            </div>
          </fieldset>
        </form>
        {data.stats.activity.length > 0 && <details>
          <summary>30-day activity</summary>
          <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>
            {['Operation','Requests','Hit rate','Model calls','Est. avoided'].map(label=><th key={label} scope="col" className="p-2">{label}</th>)}
          </tr></thead><tbody>{data.stats.activity.map(row=><tr key={row.operation}>
            <td className="p-2">{row.operation.replaceAll('_',' ')}</td><td className="p-2">{row.requests}</td>
            <td className="p-2">{(100 * row.hits / Math.max(1,row.requests)).toFixed(1)}%</td>
            <td className="p-2">{row.attempts}</td><td className="p-2">{dollars(row.avoided_usd)}</td>
          </tr>)}</tbody></table></div>
        </details>}
        {data.songs.length > 0 && <details>
          <summary>Recent cached songs</summary>
          {data.songs.map(song=><div className="archive-row" key={song.runId}>
            <span>{song.trackName} · {song.account}</span>
            {confirmSong===song.runId
              ? <span><Button disabled={busy} onClick={()=>void load({action:'invalidate',account:song.account,audioHash:song.audioHash})}>Confirm invalidation</Button><Button onClick={()=>setConfirmSong(null)}>Cancel</Button></span>
              : <Button disabled={busy} onClick={()=>setConfirmSong(song.runId)}>Invalidate cache</Button>}
          </div>)}
        </details>}
      </>}
    </div>
  </section>;
}
