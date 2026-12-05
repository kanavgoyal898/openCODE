'use client';

import { useEffect, useRef, useState } from 'react';

type State = 'idle' | 'copied' | 'failed';

export function CopyButton({ text }: { text: string }) {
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
    <button type="button" className="copy" onClick={() => void copy()}>
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}
      <span className="sr-only" aria-live="polite">
        {state === 'copied' ? 'Install commands copied' : state === 'failed' ? 'Could not copy' : ''}
      </span>
    </button>
  );
}
