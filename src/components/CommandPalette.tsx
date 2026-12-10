import { useEffect, useMemo, useRef, useState } from 'react';
import { Command, Search, X } from 'lucide-react';

export interface PaletteCommand {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  shortcut?: string;
  disabled?: boolean;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
  commands,
}: {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
}) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(id);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    const terms = q.split(/\s+/).filter(Boolean);
    return commands.filter(cmd => {
      const hay = `${cmd.group} ${cmd.label} ${cmd.hint ?? ''} ${cmd.keywords ?? ''}`.toLowerCase();
      return terms.every(t => hay.includes(t));
    });
  }, [commands, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, open]);

  if (!open) return null;

  const enabledCommands = filtered.filter(c => !c.disabled);

  const runCommand = (cmd: PaletteCommand) => {
    if (cmd.disabled) return;
    onClose();
    cmd.run();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!filtered.length) return;
      setSelectedIndex(i => (i + 1) % filtered.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!filtered.length) return;
      setSelectedIndex(i => (i - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = filtered[selectedIndex] ?? enabledCommands[0];
      if (target && !target.disabled) runCommand(target);
    }
  };

  const grouped: Array<{ group: string; items: Array<{ cmd: PaletteCommand; flatIdx: number }> }> = [];
  const groupIndex = new Map<string, number>();
  filtered.forEach((cmd, flatIdx) => {
    let idx = groupIndex.get(cmd.group);
    if (idx === undefined) {
      idx = grouped.length;
      groupIndex.set(cmd.group, idx);
      grouped.push({ group: cmd.group, items: [] });
    }
    grouped[idx].items.push({ cmd, flatIdx });
  });

  return (
    <div
      className="cmd-palette-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        className="cmd-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Studio command palette"
        onClick={e => e.stopPropagation()}
      >
        <div className="cmd-palette-input-wrap">
          <Search size={16} className="text-dim" aria-hidden="true" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Type a Studio command (jump to tab, toggle playback, fix lint, switch A1/A2/B1)…"
            aria-label="Search commands"
          />
          <button type="button" className="cmd-palette-close" onClick={onClose} aria-label="Close command palette">
            <X size={15} />
          </button>
        </div>

        <div className="cmd-palette-list" role="listbox" aria-label="Available Studio commands">
          {filtered.length === 0 ? (
            <div className="cmd-palette-empty">
              <Command size={18} aria-hidden="true" />
              <span>No commands matching &ldquo;{query.trim()}&rdquo;</span>
            </div>
          ) : (
            grouped.map(section => (
              <div key={section.group} className="cmd-palette-group">
                <div className="cmd-palette-group-title">{section.group}</div>
                {section.items.map(({ cmd, flatIdx }) => (
                  <button
                    key={cmd.id}
                    type="button"
                    role="option"
                    aria-selected={flatIdx === selectedIndex}
                    disabled={cmd.disabled}
                    className={`cmd-palette-item ${flatIdx === selectedIndex ? 'is-selected' : ''}`}
                    onMouseEnter={() => setSelectedIndex(flatIdx)}
                    onClick={() => runCommand(cmd)}
                  >
                    <span className="cmd-palette-item-copy">
                      <strong>{cmd.label}</strong>
                      {cmd.hint && <small>{cmd.hint}</small>}
                    </span>
                    {cmd.shortcut && <kbd>{cmd.shortcut}</kbd>}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>

        <footer className="cmd-palette-footer">
          <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
          <span><kbd>Enter</kbd> Run</span>
          <span><kbd>Esc</kbd> Close</span>
        </footer>
      </div>
    </div>
  );
}
