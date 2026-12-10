import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, forwardRef } from 'react';
import { AudioLines, BookOpen, FolderOpen, Menu, X, LogOut, ShieldCheck, Search } from 'lucide-react';

export function Button({
  children,
  className = '',
  variant = 'secondary',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'text' }) {
  return (
    <button
      type="button"
      {...props}
      className={`aces-button aces-button--${/(^| )bg-accent( |$)/.test(className) ? 'primary' : variant} ${className}`}
    >
      {children}
    </button>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(props, ref) {
  return <input {...props} ref={ref} />;
});

export function SectionContainer({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`section-container ${className}`}>{children}</section>;
}

export function Brand({ onHome }: { onHome: () => void }) {
  return (
    <button type="button" className="aces-brand" onClick={onHome} aria-label="ACES Music studio">
      <span className="aces-brand-emblem">
        <aces-logo size="44" theme="dark" wordmark="hide" intro="off" track="on" label="Aces Intelligence" />
      </span>
      <span className="aces-brand-text">
        <span className="aces-brand-name">
          ACES <span className="brand-subtitle">Music</span>
        </span>
        <span className="aces-brand-byline">Aces Intelligence</span>
      </span>
    </button>
  );
}

type View = 'workspace' | 'guidelines' | 'archive';
const nav = [
  { id: 'workspace', label: 'Studio', icon: AudioLines },
  { id: 'guidelines', label: 'Guidelines', icon: BookOpen },
  { id: 'archive', label: 'Library', icon: FolderOpen },
] as const;

export function Header({
  view,
  onNavigate,
  isAdmin = false,
  onOpenCommandPalette,
}: {
  view: View;
  onNavigate: (view: View) => void;
  isAdmin?: boolean;
  onOpenCommandPalette?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <header className="app-header">
      <div className="app-header-brand">
        <Brand
          onHome={() => {
            onNavigate('workspace');
            setOpen(false);
          }}
        />
        {isAdmin && (
          <span className="admin-badge" title="Signed in with administrator privileges">
            <ShieldCheck size={13} aria-hidden="true" />
            Admin
          </span>
        )}
      </div>
      <Button
        className="mobile-menu"
        aria-controls="app-navigation"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <X /> : <Menu />} Menu
      </Button>
      <nav
        id="app-navigation"
        className={open ? 'app-navigation is-open' : 'app-navigation'}
        aria-label="Main navigation"
      >
        {onOpenCommandPalette && (
          <Button
            className="nav-cmd-button"
            aria-label="Open Studio command palette (Cmd/Ctrl+K)"
            onClick={() => {
              onOpenCommandPalette();
              setOpen(false);
            }}
          >
            <Search />
            <span>Commands</span>
            <kbd>⌘K</kbd>
          </Button>
        )}
        {nav.map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            aria-current={view === id ? 'page' : undefined}
            onClick={() => {
              onNavigate(id);
              setOpen(false);
            }}
          >
            <Icon />
            {label}
          </Button>
        ))}
        <Button className="nav-signout" onClick={() => window.dispatchEvent(new Event('aces-signout'))}>
          <LogOut />
          Sign out
        </Button>
      </nav>
    </header>
  );
}
