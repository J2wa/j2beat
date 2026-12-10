import { useMemo, useState } from 'react';
import { History, RotateCcw, ArrowRight } from 'lucide-react';
import { computeAnnotationDiff } from '../../shared/annotationDiff';
import type { GlobalMetadata } from '../../shared/annotationParser';
import { buildAnnotationComparison, type WordDiffToken } from '../utils/wordDiff';
import { Button } from './BrandSystem';

export interface RevisionSnapshot {
  id: string;
  label: string;
  timestamp: number;
  text: string;
}

function renderTokens(tokens: WordDiffToken[], side: 'baseline' | 'current') {
  if (!tokens.length) return <span className="text-dim italic">Empty</span>;
  return tokens.map((token, idx) => {
    if (token.type === 'equal') return <span key={idx}>{token.text}</span>;
    if (side === 'baseline' && token.type === 'removed') {
      return (
        <del key={idx} className="diff-del">
          {token.text}
        </del>
      );
    }
    if (side === 'current' && token.type === 'added') {
      return (
        <ins key={idx} className="diff-add">
          {token.text}
        </ins>
      );
    }
    return null;
  });
}

export function DiffRevisionViewer({
  panelId,
  labelledBy,
  initialAiDraft,
  currentText,
  revisionHistory,
  disabled,
  onRollbackSegment,
  onRollbackGlobalField,
  onRestoreSnapshot,
}: {
  panelId?: string;
  labelledBy?: string;
  initialAiDraft: string | null;
  currentText: string;
  revisionHistory: RevisionSnapshot[];
  disabled?: boolean;
  onRollbackSegment: (baselineText: string, segmentIndex: number) => void;
  onRollbackGlobalField: (baselineText: string, key: keyof GlobalMetadata) => void;
  onRestoreSnapshot: (text: string, label: string) => void;
}) {
  const [baselineId, setBaselineId] = useState<string>('initial');
  const [showChangedOnly, setShowChangedOnly] = useState<boolean>(true);

  const selectedSnapshot = revisionHistory.find(s => s.id === baselineId);
  const baselineText =
    baselineId === 'initial' || !selectedSnapshot
      ? initialAiDraft || currentText
      : selectedSnapshot.text;
  const baselineLabel =
    baselineId === 'initial' || !selectedSnapshot ? 'Initial AI Draft' : selectedSnapshot.label;

  const summary = useMemo(
    () => computeAnnotationDiff(baselineText, currentText),
    [baselineText, currentText],
  );
  const comparison = useMemo(
    () => buildAnnotationComparison(baselineText, currentText),
    [baselineText, currentText],
  );

  const visibleSegments = showChangedOnly
    ? comparison.segments.filter(s => s.changed)
    : comparison.segments;
  const changedGlobal = comparison.globalFields.filter(g => g.changed);

  return (
    <div id={panelId} className="diff-viewer" role="tabpanel" aria-labelledby={labelledBy} aria-label={labelledBy ? undefined : 'Diff and revision history'} tabIndex={0}>
      <div className="diff-toolbar">
        <div className="diff-toolbar-left">
          <label className="diff-baseline-label" htmlFor="diff-baseline-select">
            Compare against
          </label>
          <select
            id="diff-baseline-select"
            value={selectedSnapshot ? baselineId : 'initial'}
            onChange={e => setBaselineId(e.target.value)}
          >
            <option value="initial">Initial AI Draft</option>
            {revisionHistory.map(snap => (
              <option key={snap.id} value={snap.id}>
                {new Date(snap.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} — {snap.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`diff-filter-pill ${showChangedOnly ? 'is-active' : ''}`}
            onClick={() => setShowChangedOnly(v => !v)}
          >
            {showChangedOnly
              ? `Changed only (${comparison.changedSegmentCount})`
              : `All segments (${comparison.segments.length})`}
          </button>
        </div>

        {comparison.totalChanges > 0 && (
          <Button
            disabled={disabled}
            onClick={() => onRestoreSnapshot(baselineText, `Revert all to ${baselineLabel}`)}
          >
            <RotateCcw size={13} aria-hidden="true" />
            Revert all to baseline
          </Button>
        )}
      </div>

      <div className="diff-metrics-strip" aria-label="Diff summary metrics">
        <span>
          Edit rate: <strong>{(summary.editDistanceRatio * 100).toFixed(1)}%</strong>
        </span>
        <span>
          Boundary MAE: <strong>{summary.boundaryMaeSec.toFixed(1)}s</strong>
        </span>
        <span>
          Sections: <strong>+{summary.sectionsAdded} / -{summary.sectionsRemoved}</strong>
        </span>
        <span>
          Instruments: <strong>+{summary.instrumentsAdded.length} / -{summary.instrumentsRemoved.length}</strong>
        </span>
        {summary.clichesRemoved.length > 0 && (
          <span>
            Clichés removed: <strong>{summary.clichesRemoved.length}</strong>
          </span>
        )}
      </div>

      {comparison.totalChanges === 0 ? (
        <div className="diff-empty-banner">
          Current annotation matches <strong>{baselineLabel}</strong> with no differences.
        </div>
      ) : (
        <div className="diff-sections-list">
          {visibleSegments.map(seg => {
            const headerTime = seg.currentSection?.startTime ?? seg.baselineSection?.startTime ?? '';
            const headerType = seg.currentSection?.type ?? seg.baselineSection?.type ?? 'segment';
            return (
              <article key={seg.index} className={`diff-card ${seg.changed ? '' : 'diff-card--unchanged'}`}>
                <header className="diff-card-header">
                  <div className="diff-card-title">
                    <span className="diff-seg-index">Segment {seg.index + 1}</span>
                    {seg.startTimeChanged && seg.baselineSection && seg.currentSection ? (
                      <span className="diff-delta-pill">
                        {seg.baselineSection.startTime} <ArrowRight size={11} aria-hidden="true" /> {seg.currentSection.startTime}
                        {seg.startTimeDeltaSec !== null
                          ? ` (${seg.startTimeDeltaSec > 0 ? `+${seg.startTimeDeltaSec}s` : `${seg.startTimeDeltaSec}s`})`
                          : ''}
                      </span>
                    ) : (
                      <span className="segment-duration-pill">{headerTime}</span>
                    )}
                    {seg.typeChanged && seg.baselineSection && seg.currentSection ? (
                      <span className="diff-delta-pill">
                        {seg.baselineSection.type} <ArrowRight size={11} aria-hidden="true" /> {seg.currentSection.type}
                      </span>
                    ) : (
                      <span className="diff-seg-type">{headerType}</span>
                    )}
                    {!seg.baselineSection && <span className="diff-inst-added">Added segment</span>}
                    {!seg.currentSection && <span className="diff-inst-removed">Removed segment</span>}
                  </div>
                  {seg.changed && (
                    <button
                      type="button"
                      disabled={disabled}
                      className="lint-fix-btn"
                      onClick={() => onRollbackSegment(baselineText, seg.index)}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      Rollback segment
                    </button>
                  )}
                </header>

                {(seg.instrumentsAdded.length > 0 || seg.instrumentsRemoved.length > 0) && (
                  <div className="diff-inst-row">
                    {seg.instrumentsAdded.map(inst => (
                      <span key={`add-${inst}`} className="diff-inst-added">+ {inst}</span>
                    ))}
                    {seg.instrumentsRemoved.map(inst => (
                      <span key={`rem-${inst}`} className="diff-inst-removed">− {inst}</span>
                    ))}
                    {seg.instrumentsUnchanged.map(inst => (
                      <span key={`eq-${inst}`} className="diff-inst-eq">{inst}</span>
                    ))}
                  </div>
                )}

                <div className="diff-split-grid">
                  <div className="diff-pane diff-pane--before">
                    <span className="diff-pane-label">{baselineLabel}</span>
                    <p>{renderTokens(seg.descriptionTokens, 'baseline')}</p>
                    {(seg.baselineSection?.melody || seg.currentSection?.melody) && (
                      <p className="diff-melody-line">
                        <strong>Melody:</strong> {renderTokens(seg.melodyTokens, 'baseline')}
                      </p>
                    )}
                  </div>
                  <div className="diff-pane diff-pane--after">
                    <span className="diff-pane-label">Current draft</span>
                    <p>{renderTokens(seg.descriptionTokens, 'current')}</p>
                    {(seg.baselineSection?.melody || seg.currentSection?.melody) && (
                      <p className="diff-melody-line">
                        <strong>Melody:</strong> {renderTokens(seg.melodyTokens, 'current')}
                      </p>
                    )}
                  </div>
                </div>
              </article>
            );
          })}

          {changedGlobal.length > 0 && (
            <section className="diff-global-group" aria-label="Global Matrix changes">
              <h4>Global Matrix Changes ({changedGlobal.length})</h4>
              {changedGlobal.map(field => (
                <article key={String(field.key)} className="diff-card">
                  <header className="diff-card-header">
                    <strong>{field.label}</strong>
                    <button
                      type="button"
                      disabled={disabled}
                      className="lint-fix-btn"
                      onClick={() => onRollbackGlobalField(baselineText, field.key)}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      Rollback field
                    </button>
                  </header>
                  <div className="diff-split-grid">
                    <div className="diff-pane diff-pane--before">
                      <span className="diff-pane-label">{baselineLabel}</span>
                      <p>{renderTokens(field.tokens, 'baseline')}</p>
                    </div>
                    <div className="diff-pane diff-pane--after">
                      <span className="diff-pane-label">Current draft</span>
                      <p>{renderTokens(field.tokens, 'current')}</p>
                    </div>
                  </div>
                </article>
              ))}
            </section>
          )}
        </div>
      )}

      {revisionHistory.length > 0 && (
        <section className="revision-history-panel" aria-label="Session revision timeline">
          <h4>
            <History size={14} aria-hidden="true" />
            Revision History ({revisionHistory.length})
          </h4>
          <ul className="revision-history-list">
            {[...revisionHistory].reverse().map(snap => {
              const isCurrent = snap.text === currentText;
              const isCompared = snap.id === baselineId;
              return (
                <li key={snap.id} className="revision-row">
                  <div className="revision-row-info">
                    <time>{new Date(snap.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                    <strong>{snap.label}</strong>
                    {isCurrent && <span className="diff-inst-added">Current</span>}
                    {isCompared && <span className="segment-duration-pill">Baseline</span>}
                  </div>
                  <div className="revision-row-actions">
                    <button
                      type="button"
                      className="lint-fix-btn"
                      onClick={() => setBaselineId(snap.id)}
                    >
                      Compare
                    </button>
                    {!isCurrent && (
                      <button
                        type="button"
                        disabled={disabled}
                        className="lint-fix-btn lint-fix-btn--ai"
                        onClick={() => onRestoreSnapshot(snap.text, `Restored: ${snap.label}`)}
                      >
                        Restore
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
