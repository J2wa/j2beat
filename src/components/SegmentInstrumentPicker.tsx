import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, Plus, Check, Scissors, Sparkles, X } from 'lucide-react';
import {
  COMMON_INSTRUMENT_PILLS,
  getRecommendedTechniques,
  normalizeCatalogText,
  searchCatalog,
} from '../utils/instrumentSearch';

export function SegmentInstrumentPicker({
  segmentIndex,
  currentInstruments,
  disabled,
  onToggleInstrument,
  onInsertTechniqueNote,
  onRefineWithTechnique,
  onClose,
}: {
  segmentIndex: number;
  currentInstruments: string[];
  disabled?: boolean;
  onToggleInstrument: (name: string) => void;
  onInsertTechniqueNote: (techniqueLabel: string, instrumentName?: string) => void;
  onRefineWithTechnique: (techniqueLabel: string, instrumentName?: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'all' | 'instruments' | 'techniques'>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [segmentIndex]);

  const recommended = useMemo(
    () => getRecommendedTechniques(currentInstruments, 8),
    [currentInstruments],
  );

  const searchResults = useMemo(
    () => (query.trim() ? searchCatalog(query, currentInstruments, mode, 16) : []),
    [query, currentInstruments, mode],
  );

  const normalizedQuery = normalizeCatalogText(query);
  const hasExactCustom = useMemo(() => {
    if (!query.trim()) return true;
    return (
      currentInstruments.some(i => normalizeCatalogText(i) === normalizedQuery) ||
      searchResults.some(
        r => r.kind === 'instrument' && normalizeCatalogText(r.name) === normalizedQuery,
      )
    );
  }, [query, normalizedQuery, currentInstruments, searchResults]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, mode]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (!query.trim() || !searchResults.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex(i => (i + 1) % searchResults.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex(i => (i - 1 + searchResults.length) % searchResults.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const item = searchResults[activeIndex];
      if (!item || disabled) return;
      if (item.kind === 'instrument') {
        onToggleInstrument(item.name);
      } else {
        onInsertTechniqueNote(item.label, item.matchedInstrument);
      }
    }
  };

  return (
    <div
      className="segment-picker"
      onClick={e => e.stopPropagation()}
      aria-label={`Instrument and technique picker for Segment ${segmentIndex + 1}`}
    >
      <div className="segment-picker-search">
        <Search size={14} className="text-dim" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          disabled={disabled}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search 100+ instruments & techniques (e.g. Rhodes, 808, rimshot, pizzicato)…"
          aria-label={`Search instruments and playing techniques for segment ${segmentIndex + 1}`}
        />
        <button
          type="button"
          className="segment-picker-close"
          onClick={onClose}
          aria-label="Close picker"
        >
          <X size={14} />
        </button>
      </div>

      <div className="segment-picker-tabs" role="group" aria-label="Catalog filter">
        {(['all', 'instruments', 'techniques'] as const).map(tab => (
          <button
            key={tab}
            type="button"
            className={`segment-picker-tab ${mode === tab ? 'is-active' : ''}`}
            onClick={() => setMode(tab)}
          >
            {tab === 'all' ? 'All' : tab === 'instruments' ? 'Instruments' : 'Techniques'}
          </button>
        ))}
      </div>

      {!query.trim() ? (
        <div className="segment-picker-defaults">
          {(mode === 'all' || mode === 'instruments') && (
            <div className="segment-picker-section">
              <span className="segment-picker-heading">Common parts</span>
              <div className="quick-tags-row">
                {COMMON_INSTRUMENT_PILLS.map(pill => {
                  const active = currentInstruments.some(
                    item => item.toLowerCase() === pill.toLowerCase(),
                  );
                  return (
                    <button
                      key={pill}
                      type="button"
                      disabled={disabled}
                      onClick={() => onToggleInstrument(pill)}
                      className={
                        'text-xs px-2 py-0.5 rounded-full border transition-colors inline-flex items-center gap-1 ' +
                        (active
                          ? 'bg-accent/20 border-accent text-accent font-semibold'
                          : 'bg-bg-card border-border-subtle text-secondary hover:text-primary hover:border-accent/40')
                      }
                    >
                      {active ? <Check size={11} /> : <Plus size={11} />}
                      {pill}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {(mode === 'all' || mode === 'techniques') && recommended.length > 0 && (
            <div className="segment-picker-section">
              <span className="segment-picker-heading">
                <Sparkles size={11} aria-hidden="true" />
                Recommended techniques for this segment
              </span>
              <div className="segment-picker-tech-chips">
                {recommended.map(tech => (
                  <div key={tech.id} className="segment-picker-tech-chip" title={tech.description}>
                    <button
                      type="button"
                      disabled={disabled}
                      className="segment-picker-tech-insert"
                      onClick={() => onInsertTechniqueNote(tech.label, tech.matchedInstrument)}
                    >
                      + {tech.label}
                      <small>({tech.matchedInstrument})</small>
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      className="segment-picker-tech-refine"
                      title={`Send "${tech.label}" into Clip Refine`}
                      aria-label={`Clip Refine with ${tech.label}`}
                      onClick={() => onRefineWithTechnique(tech.label, tech.matchedInstrument)}
                    >
                      <Scissors size={11} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <ul className="segment-picker-list" role="listbox" aria-label="Search results">
          {searchResults.map((item, idx) => (
            <li
              key={`${item.kind}-${item.id}`}
              className={`segment-picker-item ${idx === activeIndex ? 'is-active' : ''}`}
              onMouseEnter={() => setActiveIndex(idx)}
            >
              {item.kind === 'instrument' ? (
                <button
                  type="button"
                  disabled={disabled}
                  className="segment-picker-row-btn"
                  onClick={() => onToggleInstrument(item.name)}
                >
                  <div>
                    <strong>{item.name}</strong>
                    <span className="segment-picker-meta">
                      {item.familyLabel}
                      {item.aliases.length ? ` · ${item.aliases.slice(0, 2).join(', ')}` : ''}
                    </span>
                  </div>
                  <span className={`segment-picker-action-badge ${item.alreadyTagged ? 'is-added' : ''}`}>
                    {item.alreadyTagged ? 'Remove' : '+ Add tag'}
                  </span>
                </button>
              ) : (
                <div className="segment-picker-tech-row">
                  <div className="segment-picker-tech-info">
                    <div className="segment-picker-tech-title">
                      <strong>{item.label}</strong>
                      <span className="segment-picker-cat">{item.categoryLabel}</span>
                      {item.matchedInstrument && (
                        <span className="segment-picker-match">{item.matchedInstrument}</span>
                      )}
                    </div>
                    <p>{item.description}</p>
                  </div>
                  <div className="segment-picker-tech-actions">
                    <button
                      type="button"
                      disabled={disabled}
                      className="lint-fix-btn"
                      onClick={() => onInsertTechniqueNote(item.label, item.matchedInstrument)}
                    >
                      + Note
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      className="lint-fix-btn lint-fix-btn--ai"
                      onClick={() => onRefineWithTechnique(item.label, item.matchedInstrument)}
                    >
                      <Scissors size={11} aria-hidden="true" />
                      Refine
                    </button>
                  </div>
                </div>
              )}
            </li>
          ))}

          {!hasExactCustom && mode !== 'techniques' && (
            <li className="segment-picker-item">
              <button
                type="button"
                disabled={disabled}
                className="segment-picker-row-btn"
                onClick={() => {
                  onToggleInstrument(query.trim());
                  setQuery('');
                }}
              >
                <div>
                  <strong>Add custom &ldquo;{query.trim()}&rdquo;</strong>
                  <span className="segment-picker-meta">Custom instrument or vocal role tag</span>
                </div>
                <span className="segment-picker-action-badge">+ Add tag</span>
              </button>
            </li>
          )}

          {searchResults.length === 0 && hasExactCustom && (
            <li className="segment-picker-empty">No matching instruments or techniques found.</li>
          )}
        </ul>
      )}
    </div>
  );
}
