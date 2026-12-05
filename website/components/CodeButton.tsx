'use client';

import { CodeIcon, TriangleDownIcon } from '@primer/octicons-react';
import { useEffect, useRef, useState } from 'react';
import { CopyButton } from './CopyButton';

/** GitHub's green "Code" button: opens a panel with the clone URL. */
export function CodeButton({ cloneUrl }: { cloneUrl: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="code-btn" ref={root}>
      <button
        type="button"
        className="btn btn--primary"
        aria-expanded={open}
        aria-controls="clone-panel"
        onClick={() => setOpen((o) => !o)}
      >
        <CodeIcon size={16} /> Code <TriangleDownIcon size={16} />
      </button>
      {open && (
        <div className="popover" id="clone-panel">
          <p className="popover__title">Clone with HTTPS</p>
          <div className="input-group">
            <input
              className="input"
              readOnly
              value={cloneUrl}
              aria-label="Clone URL"
              onFocus={(e) => e.target.select()}
            />
            <CopyButton text={cloneUrl} label="Copy the clone URL" />
          </div>
          <p className="popover__note">
            Or with the GitHub CLI: <code>gh repo clone kanavgoyal898/openCODE</code>
          </p>
        </div>
      )}
    </div>
  );
}
