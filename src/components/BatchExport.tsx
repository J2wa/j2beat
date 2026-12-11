import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Download, X } from 'lucide-react';
import {
  clientFields, defaultExportOptions, exportFields, type ExportField, type ExportFilters, type ExportFormat,
  type ExportJob, type ExportList, type ExportOptions, type ExportPreset, type ExportStats, type ExportSummary,
} from '../../shared/annotationExport';
import { Button } from './BrandSystem';

const formats: Record<ExportFormat, string> = {
  'zip-txt': 'ZIP of TXT files', 'zip-json': 'ZIP of JSON files', xlsx: 'Excel workbook (.xlsx)',
  csv: 'ZIP of CSV files', json: 'JSON', jsonl: 'JSONL', txt: 'Combined TXT',
};
const fields: Record<ExportField, string> = {
  matrix: 'Global Matrix', sections: 'Section descriptions', tags: 'Tags', metadata: 'Song metadata',
  annotation: 'Complete finalized annotation', research: 'Research and citations', fingerprint: 'Acoustic fingerprint',
  annotator: 'Annotator information', model: 'Model information', tokens: 'Token usage', cost: 'Estimated API cost', qa: 'QA information',
};
const stageNames: Record<ExportJob['stage'], string> = {
  preparing: 'Preparing export', retrieving: 'Retrieving finalized annotations', processing: 'Processing records',
  generating: 'Generating files', compressing: 'Compressing archive', ready: 'Download ready', failed: 'Export failed',
};
const textFilters = [['title','Song title'],['artist','Artist'],['filename','Original filename'],['model','Model'],
  ['project','Project'],['genre','Genre'],['language','Song language']] as const;
const currency = new Intl.NumberFormat('en-US', { style:'currency',currency:'USD',maximumFractionDigits:6 });
const names = new Intl.NumberFormat();
const freshOptions = (): ExportOptions => ({ ...defaultExportOptions, selection: { kind:'ids', ids:[] } });
const storageKey = 'aces-music-export-content-presets';
type CustomPresets = { name: string; fields: ExportField[] }[];

function readPresets(): CustomPresets {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(data) ? data.filter(item => typeof item?.name === 'string' &&
      Array.isArray(item.fields) && item.fields.every(field => exportFields.includes(field))) : [];
  } catch { return []; }
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function rowKey(row: ExportList['rows'][number]) { return `${row.id}:${row.version}`; }

async function request<T>(query: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/exports' + query, { signal, ...(body && {
    method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body),
  }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Batch Export is unavailable.');
  return data;
}

function localDate(value: Date) {
  const year = value.getFullYear();
  return `${year}-${String(value.getMonth() + 1).padStart(2,'0')}-${String(value.getDate()).padStart(2,'0')}`;
}
const dateInput = (value?: string, through = false) => {
  if (!value) return '';
  const date = new Date(value);
  if (through) date.setDate(date.getDate() - 1);
  return localDate(date);
};

function dateRange(period: 'today' | 'week' | 'month'): ExportFilters {
  const start = new Date();
  start.setHours(0,0,0,0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  if (period === 'week') {
    start.setDate(start.getDate() - (start.getDay() + 6) % 7);
    end.setTime(start.getTime());
    end.setDate(end.getDate() + 7);
  }
  if (period === 'month') {
    start.setDate(1);
    end.setTime(start.getTime());
    end.setMonth(end.getMonth() + 1);
  }
  return { from:start.toISOString(), through:end.toISOString() };
}

export type OpenOptions = { filters?: ExportFilters; selection?: ExportOptions['selection']; preset?: ExportPreset };
export function BatchExportButton({ onClick }: { onClick: () => void }) {
  return <Button type="button" onClick={onClick}><Download size={15} aria-hidden="true" /> Batch Export</Button>;
}

export function ExportManagement({ open, refresh }: { open: (seed?: OpenOptions) => void; refresh:boolean }) {
  const [stats, setStats] = useState<ExportStats>();
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (!refresh) return;
    const controller = new AbortController();
    request<ExportStats>('?action=dashboard',undefined,controller.signal).then(result => { setStats(result); setProblem(''); }).catch(error => {
      if (!controller.signal.aborted) setProblem(error.message);
    });
    return () => controller.abort();
  }, [refresh]);
  const filtered = { kind:'filtered' } as const;
  const all = { kind:'all' } as const;
  return <section className="team-library-section batch-export-management" aria-label="Export Management">
    <div className="team-library-header"><h3>Export Management</h3><BatchExportButton onClick={() => open()} /></div>
    {problem && <p role="alert">{problem}</p>}
    {stats && <><dl className="batch-export-metrics">
      <div><dt>Finalized</dt><dd>{names.format(stats.total)}</dd></div><div><dt>Finalized audio hours</dt><dd>{(stats.duration / 3600).toFixed(2)}</dd></div>
      <div><dt>Exported</dt><dd>{names.format(stats.exported)}</dd></div><div><dt>Not yet exported</dt><dd>{names.format(stats.unexported)}</dd></div>
      <div><dt>Duplicate audio groups</dt><dd>{names.format(stats.duplicateGroups)}</dd></div><div><dt>Annotations with duplicate audio</dt><dd>{names.format(stats.duplicateAnnotations)}</dd></div>
      <div><dt>Without verified audio hash</dt><dd>{names.format(stats.withoutHash)}</dd></div></dl>
      <div className="batch-export-grid">
        {([['Finalized by account',stats.accounts], ['Finalized by project',stats.projects]] as const).map(([title,groups]) => <details key={title}>
          <summary>{title}</summary><ul>{groups.map(group => <li key={group.name ?? ''}>{group.name || 'Unrecorded'} · {names.format(group.count)}</li>)}</ul>
        </details>)}
      </div></>}
    <div className="batch-export-actions">
      <Button onClick={() => open({ selection:all })}>Export All Finalized</Button>
      <Button onClick={() => open({ filters:dateRange('today'), selection:filtered })}>Export Today’s Finalized</Button>
      <Button onClick={() => open({ filters:dateRange('week'), selection:filtered })}>Export This Week</Button>
      <Button onClick={() => open({ filters:dateRange('month'), selection:filtered })}>Export This Month</Button>
      <Button onClick={() => open()}>Export by Account</Button>
      <Button onClick={() => open({ filters:{status:'unexported'}, selection:filtered })}>Export Unexported Annotations</Button>
      <Button onClick={() => open({ preset:'client', selection:all })}>Export Client Delivery Package</Button>
      <Button onClick={() => open({ preset:'internal', selection:all })}>Export Full Internal Dataset</Button>
    </div>
    <ExportActivity refresh={Number(refresh)} />
  </section>;
}

function ExportItems({ id }: { id: string }) {
  const [page,setPage] = useState(0);
  const [data,setData] = useState<{ items:{ annotation_id:string; version:number }[]; hasMore:boolean }>();
  const [error,setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    request<typeof data>(`?action=items&id=${id}&page=${page}`,undefined,controller.signal).then(setData).catch(cause => {
      if (!controller.signal.aborted) setError(cause.message);
    });
    return () => controller.abort();
  }, [id,page]);
  return <div>{error && <p role="alert">{error}</p>}
    <ul aria-label="Annotation identifiers">{data?.items.map(item => <li key={`${item.annotation_id}:${item.version}`}>
      <code>{item.annotation_id}</code> · v{item.version}
    </li>)}</ul>
    <div className="batch-export-actions"><Button disabled={!page} onClick={() => setPage(page-1)}>Previous IDs</Button>
      <Button disabled={!data?.hasMore} onClick={() => setPage(page+1)}>Next IDs</Button></div></div>;
}

function ExportActivity({ refresh = 0 }: { refresh?: number }) {
  const [page,setPage] = useState(0);
  const [records,setRecords] = useState<{ jobs:ExportJob[]; hasMore:boolean }>();
  const [visible,setVisible] = useState(false);
  const [detail,setDetail] = useState('');
  const [error,setError] = useState('');
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    request<typeof records>(`?action=history&page=${page}`,undefined,controller.signal).then(result => {
      setRecords(result); setError('');
    }).catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  },[page,visible,refresh]);
  return <details onToggle={event => setVisible(event.currentTarget.open)}><summary>Export activity</summary>
    {error && <p role="alert">{error}</p>}
    {records?.jobs.length === 0 && <p>No export activity yet.</p>}
    {records?.jobs.map(job => <div className="batch-export-activity" key={job.id}>
      <strong>{formats[job.options.format]}</strong> · {names.format(job.annotation_count)} annotations · {stageNames[job.stage]}
      <div>{new Date(job.created_at).toLocaleString()} · {job.requested_by} {job.file_size != null && ` · ${sizeLabel(job.file_size)}`} {job.downloaded_at && ' · Transfer completed'}</div>
      <Button aria-expanded={detail === job.id} onClick={() => setDetail(detail === job.id ? '' : job.id)}>Export details</Button>
      {detail === job.id && <><p>Export ID <code>{job.id}</code></p><p>Selection {job.options.selection.kind === 'all' ? 'All finalized' : job.options.selection.kind === 'ids' ? 'Individual annotations' : 'All matching filters'}</p>
        <pre>{JSON.stringify(job.options.filters,null,2)}</pre><ExportItems id={job.id} /></>}
    </div>)}
    {!!records?.jobs.length && <div className="batch-export-actions"><Button disabled={!page} onClick={() => setPage(page-1)}>Previous activity</Button>
      <Button disabled={!records.hasMore} onClick={() => setPage(page+1)}>Next activity</Button></div>}
  </details>;
}

export function BatchExportDialog({ admin, seed, onClose }: { admin:boolean; seed?:OpenOptions; onClose:() => void }) {
  const [options,setOptions] = useState<ExportOptions>(() => ({ ...freshOptions(), ...seed,
    filters:seed?.filters ?? {}, fields:seed?.preset === 'internal' ? [...exportFields] : clientFields }));
  const [page,setPage] = useState(0);
  const [list,setList] = useState<ExportList>();
  const [preview,setPreview] = useState<ExportSummary>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [job,setJob] = useState<ExportJob>();
  const [jobId,setJobId] = useState('');
  const [refresh,setRefresh] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const [custom,setCustom] = useState(readPresets);
  const [presetName,setPresetName] = useState('');
  const formVersion = useRef(0);
  const active = busy || Boolean(jobId && !job) || Boolean(job && !['failed','ready'].includes(job.stage));
  useEffect(() => { dialog.current?.showModal(); },[]);

  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    setError('');
    const timer = window.setTimeout(async () => {
      try {
        const browsing: ExportOptions = { ...options, duplicate:'all', selection:{kind:'filtered'} };
        const listed = request<ExportList>('',{action:'preview',options:browsing,page},controller.signal);
        const same = options.duplicate === 'all' && options.selection.kind === 'filtered';
        const selected = same ? listed : request<ExportSummary>('',{action:'preview',options,page:0},controller.signal);
        const [next, summary] = await Promise.all([listed,selected]);
        if (!controller.signal.aborted) { setList(next); setPreview(summary); }
      } catch (cause) {
        if (!controller.signal.aborted) { setList(undefined); setError(cause.message); }
      }
    },160);
    return () => { window.clearTimeout(timer); controller.abort(); };
  },[options,page,refresh]);

  useEffect(() => {
    if (!jobId) return;
    const controller = new AbortController();
    let timer: number;
    let errors = 0;
    const started = Date.now();
    async function poll() {
      try {
        const next = await request<ExportJob>(`?action=status&id=${jobId}`,undefined,controller.signal);
        if (controller.signal.aborted) return;
        setJob(next); errors = 0;
        if (next.stage === 'failed' || next.downloaded_at || Date.now() - started > 7 * 60_000) {
          setRefresh(value => value + 1);
          return;
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (++errors >= 6) { setError(cause.message); setJobId(''); setJob(undefined); return; }
      }
      timer = window.setTimeout(poll,1000);
    }
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  },[jobId]);

  function setSelection(selection: ExportOptions['selection']) { setOptions(current => ({ ...current, selection })); }
  function toggleIds(ids: string[], checked: boolean) {
    const selected = options.selection.kind === 'ids' ? options.selection.ids : [];
    const remove = new Set(ids);
    setSelection({ kind:'ids', ids:checked ? [...new Set([...selected,...ids])] : selected.filter(id => !remove.has(id)) });
  }
  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const filters: ExportFilters = {};
    for (const [key] of textFilters) {
      const value = String(form.get(key) ?? '').trim();
      if (value) filters[key] = value;
    }
    const accounts = String(form.get('accounts') ?? '').split('\n').map(account => account.trim()).filter(Boolean);
    const modes = form.getAll('modes').map(String);
    if (accounts.length) filters.accounts = accounts;
    if (modes.length) filters.modes = modes;
    const from = form.get('from');
    const through = form.get('through');
    if (from) filters.from = new Date(`${from}T00:00:00`).toISOString();
    if (through) {
      const end = new Date(`${through}T00:00:00`); end.setDate(end.getDate()+1); filters.through = end.toISOString();
    }
    if (filters.from && filters.through && filters.from >= filters.through) { setError('Choose a valid finalization date range.'); return; }
    const status = form.get('status');
    if (status === 'exported' || status === 'unexported') filters.status = status;
    if (form.get('goldOnly')) filters.goldOnly = true;
    setOptions(current => ({ ...current, filters, selection:current.selection.kind === 'all' ? {kind:'filtered'} : current.selection }));
    setError(''); setPage(0); setList(undefined);
  }
  function choosePreset(preset: ExportPreset, customFields?: ExportField[]) {
    const selected = preset === 'client' ? clientFields : preset === 'internal' ? [...exportFields] : customFields || options.fields;
    setOptions(current => ({ ...current, preset, fields:selected, group:current.group === 'account' && !selected.includes('annotator') ||
      ['project','date'].includes(current.group) && !selected.includes('metadata') ? 'none' : current.group }));
  }
  function savePreset() {
    const name = presetName.trim();
    if (!name) return;
    const updated = [{name,fields:options.fields}, ...custom.filter(item => item.name !== name)].slice(0,20);
    try { localStorage.setItem(storageKey,JSON.stringify(updated)); setCustom(updated); setPresetName(''); }
    catch { setError('Could not save this preset in your browser.'); }
  }
  async function startExport() {
    setBusy(true); setError(''); setJob(undefined); setJobId('');
    try {
      const result = await request<{id:string}>('',{action:'create',options});
      const link = document.createElement('a');
      link.href = `/api/exports?action=download&id=${encodeURIComponent(result.id)}`;
      link.setAttribute('download','');
      document.body.appendChild(link);
      link.click(); link.remove();
      setJobId(result.id);
    } catch (cause) { setError(cause.message); }
    finally { setBusy(false); }
  }

  const explicitIds = options.selection.kind === 'ids' ? new Set(options.selection.ids) : null;
  const pageIds = list?.rows.map(rowKey) ?? [];
  const allOnPage = Boolean(pageIds.length && pageIds.every(id => explicitIds?.has(id)));
  const percent = job ? Math.round(job.processed / Math.max(1,job.annotation_count) * 100) : 0;
  return <dialog className="batch-export-dialog" aria-labelledby="batch-export-title" ref={dialog} onCancel={event => {
    event.preventDefault(); if (!active) onClose();
  }}>
    <div className="batch-export-layout">
      <header className="batch-export-header"><h2 id="batch-export-title">Batch Export</h2>
        <Button aria-label="Close Batch Export" disabled={active} onClick={onClose}><X size={18} /></Button></header>
      {error && <p role="alert" className="batch-export-error">{error}</p>}
      <fieldset disabled={active} className="batch-export-form">
        <form key={formVersion.current} onSubmit={applyFilters}>
          <div className="batch-export-grid">
            {textFilters.map(([key,label]) => <label key={key}>{label}<input name={key} maxLength={500} defaultValue={options.filters[key]} /></label>)}
            {admin && <label>Accounts, one exact name per line<textarea name="accounts" rows={2} defaultValue={options.filters.accounts?.join('\n')} /></label>}
            <label>Finalized from<input type="date" name="from" defaultValue={dateInput(options.filters.from)} /></label>
            <label>Finalized through<input type="date" name="through" defaultValue={dateInput(options.filters.through,true)} /></label>
            <label>Export status<select name="status" defaultValue={options.filters.status ?? ''}>
              <option value="">All statuses</option><option value="unexported">Not Yet Exported</option><option value="exported">Previously exported</option>
            </select></label>
          </div>
          <div className="batch-export-actions"><span>Modes</span>{['a1','a2','b1','manual','legacy','balanced','budget'].map(mode => <label key={mode}>
            <input type="checkbox" name="modes" value={mode} defaultChecked={options.filters.modes?.includes(mode)} /> {mode.toUpperCase()}
          </label>)}<label><input type="checkbox" name="goldOnly" defaultChecked={options.filters.goldOnly} /> Gold exemplars</label></div>
          <div className="batch-export-actions"><Button type="submit">Apply filters</Button><Button type="button" onClick={() => {
            formVersion.current++; setOptions(current => ({ ...current, filters:{} })); setPage(0); setError('');
          }}>Reset filters</Button></div>
        </form>
        <div className="batch-export-actions">
          <Button disabled={!pageIds.length || !explicitIds} onClick={() => toggleIds(pageIds,!allOnPage)}>{allOnPage ? 'Clear current page' : 'Select current page'}</Button>
          <Button onClick={() => setSelection({kind:'filtered'})}>Select all matching filters</Button>
          <Button onClick={() => setSelection({kind:'all'})}>Select all finalized</Button>
          <Button onClick={() => setSelection({ kind:'ids', ids:[] })}>Clear selection</Button>
        </div>
        {!explicitIds && <p className="field-hint">{options.selection.kind === 'all' ? 'All accessible finalized annotations selected.' : 'All annotations matching the active filters selected.'} Clear selection to use individual checkboxes.</p>}
        <div className="batch-export-table" aria-busy={!list}><table><thead><tr>{['Select','Song','Artist',...(admin ? ['Account'] : []),'Finalized','Mode','Export status'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{list?.rows.map(row => <tr key={rowKey(row)}><td><input aria-label={`Select ${row.title} version ${row.version}`} type="checkbox"
            disabled={!explicitIds} checked={!explicitIds || explicitIds.has(rowKey(row))} onChange={event => toggleIds([rowKey(row)],event.target.checked)} /></td>
            <td>{row.title}{options.historical && <small> · v{row.version}</small>}</td><td>{row.artist || '—'}</td>
            {admin && <td>{row.account || '—'}</td>}<td>{new Date(row.finalizedAt).toLocaleString()}</td><td>{row.mode?.toUpperCase() || '—'}</td>
            <td>{row.exported ? 'Exported' : 'Not Yet Exported'}</td></tr>)}</tbody></table>
          {list?.rows.length === 0 && <p>No finalized annotations match these filters.</p>}
        </div>
        <div className="batch-export-actions"><Button disabled={!page} onClick={() => setPage(page-1)}>Previous page</Button>
          <Button disabled={!list?.hasMore} onClick={() => setPage(page+1)}>Next page</Button></div>
        <div className="batch-export-grid batch-export-settings">
          <label>Format<select value={options.format} onChange={event => setOptions({ ...options,format:event.target.value as ExportFormat,group:'none' })}>
            {Object.entries(formats).map(([value,label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          {options.format.startsWith('zip-') && <label>Group files by<select value={options.group} onChange={event => setOptions({ ...options,group:event.target.value as ExportOptions['group'] })}>
            <option value="none">No grouping</option><option value="account" disabled={!options.fields.includes('annotator')}>Account</option><option value="project" disabled={!options.fields.includes('metadata')}>Project</option><option value="date" disabled={!options.fields.includes('metadata')}>Finalization date</option>
          </select></label>}
          <label>Duplicate audio<select value={options.duplicate} onChange={event => setOptions({ ...options,duplicate:event.target.value as ExportOptions['duplicate'] })}>
            <option value="all">Include all selected records</option><option value="one">One per verified audio hash</option><option value="latest">Latest per verified audio hash</option>
          </select></label>
          <label>Finalized versions<select value={options.historical ? 'all' : 'latest'} onChange={event => {
            setPage(0); setOptions({ ...options,historical:event.target.value === 'all',selection:options.selection.kind === 'ids' ? {kind:'ids',ids:[]} : options.selection });
          }}><option value="latest">Latest version only</option><option value="all">All finalized versions</option></select></label>
          <label>Content preset<select value={options.preset} onChange={event => {
            const saved = custom.find(item => `saved:${item.name}` === event.target.value);
            if (saved) choosePreset('custom',saved.fields); else choosePreset(event.target.value as ExportPreset);
          }}><option value="client">Client Delivery</option><option value="internal">Internal Full Export</option><option value="custom">Custom</option>
            {custom.map(item => <option key={item.name} value={`saved:${item.name}`}>{item.name}</option>)}</select></label>
        </div>
        <details><summary>Export content</summary><div className="batch-export-grid">{exportFields.map(field => <label key={field}>
          <input type="checkbox" checked={options.fields.includes(field)} onChange={event => {
            const next = event.target.checked ? [...options.fields,field] : options.fields.filter(item => item !== field);
            const group = options.group === 'account' && !next.includes('annotator') || ['project','date'].includes(options.group) && !next.includes('metadata') ? 'none' : options.group;
            if (next.length) setOptions({ ...options,preset:'custom',fields:next,group });
          }} /> {fields[field]}</label>)}</div>
          <p className="field-hint">The complete finalized text keeps all text and tags saved in the annotation. Content choices control the separate export fields.</p>
          {options.preset === 'custom' && <div className="batch-export-actions"><label>Preset name<input value={presetName} maxLength={60} onChange={event => setPresetName(event.target.value)} /></label>
            <Button onClick={savePreset} disabled={!presetName.trim()}>Save preset</Button></div>}
        </details>
      </fieldset>
      <div className="batch-export-footer"><div aria-live="polite">
        {preview ? <p><strong>{names.format(preview.count)} selected</strong> · Estimated {sizeLabel(preview.estimatedBytes)}
          {admin && preview.cost != null && ` · Estimated API cost ${currency.format(preview.cost)}`}</p> : <p>Calculating selection…</p>}
        {job && <div role="status"><strong>{stageNames[job.stage]}</strong> · {job.processed} of {job.annotation_count} · {percent}%
          <progress max={100} value={percent} aria-label="Export progress" />
          {job.error && <div>{job.error}</div>}{job.file_size != null && <div>{sizeLabel(job.file_size)}{job.downloaded_at && ' · Transfer completed'}</div>}</div>}
        {jobId && !job && <p role="status">Preparing export…</p>}
      </div><Button variant="primary" onClick={startExport} disabled={!preview?.count || active || preview.count > 10000}>Generate and download</Button></div>
      {preview?.count > 10000 && <p role="alert">Select 10,000 annotations or fewer per export.</p>}
      <ExportActivity refresh={refresh} />
    </div>
  </dialog>;
}
