'use client';

import { CheckIcon, CopyIcon } from '@primer/octicons-react';
import { useEffect, useRef, useState } from 'react';

type State = 'idle' | 'copied' | 'failed';

/** GitHub's clipboard button: an icon that turns into a check once the text is copied. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<State>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const show = (next: State) => {
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 1500);
  };

  const copy = async () => {
    try {
      // `navigator.clipboard` is undefined on insecure origins (plain http).
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(text);
      show('copied');
    } catch {
      show('failed');
    }
  };

  return (
    <button
      type="button"
      className={`btn btn--icon ${state === 'copied' ? 'btn--copied' : ''}`}
      aria-label={state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
      title={state === 'failed' ? 'Copy failed: select the text instead' : label}
      onClick={() => void copy()}
    >
      {state === 'copied' ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
      <span className="sr-only" aria-live="polite">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : ''}
      </span>
    </button>
  );
}
