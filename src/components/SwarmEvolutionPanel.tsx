import { useState } from 'react';
import { Sparkles, Check, RotateCcw, Download, RefreshCw, AlertTriangle } from 'lucide-react';
import {
  approvePlaybook,
  fetchEvolutionDashboard,
  rollbackPlaybook,
  trainingDatasetDownloadUrl,
  triggerOptimization,
  type EvolutionDashboardData,
} from '../services/swarmService';
import { Button } from './BrandSystem';

export function SwarmEvolutionPanel({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [runningOpt, setRunningOpt] = useState(false);
  const [data, setData] = useState<EvolutionDashboardData | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function load() {
    if (loading) return;
    setLoading(true);
    setError('');
    try {
      const next = await fetchEvolutionDashboard();
      setData(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load evolution metrics.');
    } finally {
      setLoading(false);
    }
  }

  async function runOptimizer(force = false) {
    if (runningOpt || disabled) return;
    setRunningOpt(true);
    setError('');
    setNotice('');
    try {
      const report = await triggerOptimization(force);
      setNotice(report.summary);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Optimization failed.');
    } finally {
      setRunningOpt(false);
    }
  }

  async function handleApprove(version: number) {
    setError('');
    setNotice('');
    try {
      await approvePlaybook(version);
      setNotice(`Playbook v${version} is now active across the swarm.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not approve playbook.');
    }
  }

  async function handleRollback(version: number) {
    setError('');
    setNotice('');
    try {
      await rollbackPlaybook(version);
      setNotice(`Rolled back active playbook to v${version}.`);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not roll back playbook.');
    }
  }

  const latestCandidate = data?.playbooks.find(p => p.status === 'candidate');
  const archivedPlaybooks = data?.playbooks.filter(p => p.status === 'archived') ?? [];

  return (
    <details
      className="swarm-evolution-panel"
      open={open}
      onToggle={event => {
        const nextOpen = event.currentTarget.open;
        setOpen(nextOpen);
        if (nextOpen && !data && !loading) void load();
      }}
    >
      <summary>
        <Sparkles size={15} aria-hidden="true" />
        <span>Swarm Self-Improvement &amp; Playbook Evolution</span>
        {data && (
          <small className="swarm-evolution-pill">
            Playbook v{data.activePlaybook.version} · {data.metrics.totalGold} Gold · {data.metrics.unanalyzedDiffs} new diffs
          </small>
        )}
      </summary>

      <div className="swarm-evolution-body">
        <div className="swarm-evolution-toolbar">
          <Button disabled={loading} onClick={() => void load()}>
            <RefreshCw size={14} /> {loading ? 'Loading…' : 'Refresh metrics'}
          </Button>
          <Button
            variant="primary"
            disabled={runningOpt || disabled || !data?.metrics.supabaseConfigured}
            onClick={() => void runOptimizer(false)}
          >
            <Sparkles size={14} /> {runningOpt ? 'Optimizing…' : 'Run Self-Improvement Optimizer'}
          </Button>
          {data && data.metrics.unanalyzedDiffs === 0 && data.metrics.totalFinalized > 0 && (
            <Button disabled={runningOpt || disabled} onClick={() => void runOptimizer(true)}>
              Re-analyze latest diffs
            </Button>
          )}
          <a className="aces-button aces-button--secondary" href={trainingDatasetDownloadUrl('sft')}>
            <Download size={14} /> Export SFT JSONL
          </a>
          <a className="aces-button aces-button--secondary" href={trainingDatasetDownloadUrl('dpo')}>
            <Download size={14} /> Export DPO JSONL
          </a>
        </div>

        {notice && <p className="swarm-evolution-notice" role="status">{notice}</p>}
        {error && <p className="paid-gemini-error" role="alert">{error}</p>}

        {data && !data.metrics.supabaseConfigured && (
          <p className="field-hint">
            Supabase is not connected yet. Configure <code>SUPABASE_URL</code> and <code>SUPABASE_SERVICE_ROLE_KEY</code> in Vercel and run <code>supabase/migrations/001_swarm_learning.sql</code> to enable persistent self-improvement.
          </p>
        )}

        {data && data.metrics.supabaseConfigured && (
          <>
            <div className="swarm-metrics-grid">
              <div className="swarm-metric-card">
                <span>Runs / Finalized</span>
                <strong>{data.metrics.totalRuns} / {data.metrics.totalFinalized}</strong>
              </div>
              <div className="swarm-metric-card">
                <span>Gold / Eval Holdout</span>
                <strong>{data.metrics.totalGold} / {data.metrics.totalHoldout}</strong>
              </div>
              <div className="swarm-metric-card">
                <span>Avg Human Edit Rate</span>
                <strong>{(data.metrics.avgEditDistanceRatio * 100).toFixed(1)}%</strong>
              </div>
              <div className="swarm-metric-card">
                <span>Avg Cost / Track</span>
                <strong>${data.metrics.avgCostUsd.toFixed(3)}</strong>
              </div>
              <div className="swarm-metric-card">
                <span>Avg Lint Score</span>
                <strong>{data.metrics.avgLintScore}/100</strong>
              </div>
            </div>

            {data.metrics.modelScorecards.length > 0 && (
              <div className="swarm-playbook-box">
                <h3>Model Scorecards</h3>
                <table className="swarm-scorecard-table">
                  <thead>
                    <tr>
                      <th scope="col">Model</th>
                      <th scope="col">Runs</th>
                      <th scope="col">Avg Cost</th>
                      <th scope="col">Avg Lint</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.metrics.modelScorecards.map(score => (
                      <tr key={score.model}>
                        <td className="mono">{score.model}</td>
                        <td className="mono">{score.runs}</td>
                        <td className="mono">${score.avgCostUsd.toFixed(4)}</td>
                        <td className="mono">{score.avgLintScore}/100</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {(data.metrics.topAddedInstruments.length > 0 || data.metrics.topRemovedInstruments.length > 0 || data.metrics.topRelabels.length > 0) && (
              <div className="swarm-diff-trends">
                {data.metrics.topAddedInstruments.length > 0 && (
                  <p><strong>Most added instruments:</strong> {data.metrics.topAddedInstruments.map(i => `${i.name} (${i.count})`).join(', ')}</p>
                )}
                {data.metrics.topRemovedInstruments.length > 0 && (
                  <p><strong>Most removed instruments:</strong> {data.metrics.topRemovedInstruments.map(i => `${i.name} (${i.count})`).join(', ')}</p>
                )}
                {data.metrics.topRelabels.length > 0 && (
                  <p><strong>Frequent relabels:</strong> {data.metrics.topRelabels.map(r => `${r.from} → ${r.to} (${r.count})`).join(', ')}</p>
                )}
              </div>
            )}

            <div className="swarm-playbook-box">
              <h3>Active Playbook v{data.activePlaybook.version}</h3>
              <ul>
                {data.activePlaybook.learnedRules.map(rule => (
                  <li key={rule.id}>{rule.rule}</li>
                ))}
              </ul>
              {data.activePlaybook.clicheBlocklist.length > 0 && (
                <p className="field-hint">Blocked clichés: {data.activePlaybook.clicheBlocklist.join(', ')}</p>
              )}
              {archivedPlaybooks.length > 0 && (
                <div className="swarm-rollback-row">
                  <span>Quick rollback:</span>
                  {archivedPlaybooks.slice(0, 3).map(old => (
                    <Button key={old.version} onClick={() => void handleRollback(old.version)}>
                      <RotateCcw size={13} /> Restore v{old.version}
                    </Button>
                  ))}
                </div>
              )}
            </div>

            {latestCandidate && (
              <div className="swarm-candidate-box">
                <div className="swarm-candidate-header">
                  <strong>Candidate Playbook v{latestCandidate.version}</strong>
                  {latestCandidate.evalMetrics?.regressionDetected ? (
                    <span className="swarm-badge swarm-badge--warn"><AlertTriangle size={13} /> Regression Blocked</span>
                  ) : (
                    <span className="swarm-badge swarm-badge--pass"><Check size={13} /> Eval Passed</span>
                  )}
                </div>
                {latestCandidate.diagnosisSummary && <p>{latestCandidate.diagnosisSummary}</p>}
                {latestCandidate.evalMetrics && (
                  <p className="field-hint">
                    Holdout ({latestCandidate.evalMetrics.sampleCount} tracks): Lint {latestCandidate.evalMetrics.baselineLintScore} → {latestCandidate.evalMetrics.candidateLintScore} · Errors {latestCandidate.evalMetrics.baselineErrorRate} → {latestCandidate.evalMetrics.candidateErrorRate}
                  </p>
                )}
                <ul>
                  {latestCandidate.learnedRules.map(rule => (
                    <li key={rule.id}>{rule.rule}</li>
                  ))}
                </ul>
                {!latestCandidate.evalMetrics?.regressionDetected && (
                  <Button variant="primary" onClick={() => void handleApprove(latestCandidate.version)}>
                    <Check size={14} /> Approve &amp; Activate v{latestCandidate.version}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </details>
  );
}
