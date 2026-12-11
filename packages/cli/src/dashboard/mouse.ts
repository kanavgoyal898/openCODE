/**
 * Mouse input for the dashboard. Ink has no mouse API and drops mouse reports, so this takes
 * them out of stdin before Ink reads it. It asks the terminal for SGR reports of presses and of
 * moves while a button is held (modes 1002 and 1006).
 */

export interface MouseEvent {
  type: 'press' | 'drag' | 'release';
  /** 0 left, 1 middle, 2 right. */
  button: number;
  /** 1-based terminal column and row. */
  x: number;
  y: number;
}

export type MouseListener = (e: MouseEvent) => void;

const ESC = '\x1b';
// eslint-disable-next-line no-control-regex -- terminal reports start with ESC
const REPORT = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
// eslint-disable-next-line no-control-regex -- terminal reports start with ESC
const PARTIAL = /\x1b(\[(<[\d;]*)?)?$/;
const MOTION = 32;
const WHEEL = 64;
const ON = `${ESC}[?1002h${ESC}[?1006h`;
const OFF = `${ESC}[?1006l${ESC}[?1002l`;
/** How long an escape at the end of the input waits for the rest of a report before Ink gets it. */
const ESC_WAIT_MS = 50;

/**
 * Split terminal input into the keys (for Ink) and the mouse reports in it. The wheel becomes
 * arrow keys, as terminals send in the alternate screen without mouse reporting. `rest` is a
 * report cut off at the end (or an escape that may start one), to put in front of the next chunk.
 */
export function splitMouse(input: string): { text: string; events: MouseEvent[]; rest: string } {
  const events: MouseEvent[] = [];
  let text = input.replace(REPORT, (_, b: string, x: string, y: string, end: string) => {
    const code = Number(b);
    if (code & WHEEL) return (code & 1) === 0 ? `${ESC}[A` : `${ESC}[B`;
    events.push({
      type: end === 'm' ? 'release' : code & MOTION ? 'drag' : 'press',
      button: code & 3,
      x: Number(x),
      y: Number(y),
    });
    return '';
  });
  const rest = PARTIAL.exec(text)?.[0] ?? '';
  text = text.slice(0, text.length - rest.length);
  return { text, events, rest };
}

/**
 * Turn on mouse reporting and filter `stdin.read()` so Ink sees only keys. `pause` hands the
 * terminal back (for $EDITOR); `dispose` turns reporting off for good.
 */
export function installMouse(stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream) {
  const listeners = new Set<MouseListener>();
  const original = stdin.read;
  const read = original.bind(stdin);
  let carry = '';
  // An escape key and the start of a report look the same; if nothing follows within
  // ESC_WAIT_MS, what was held back is a key, and Ink reads it on the next 'readable'.
  let timer: NodeJS.Timeout | undefined;
  let flush = false;
  stdin.read = ((size?: number) => {
    clearTimeout(timer);
    if (flush) {
      flush = false;
      const held = carry;
      carry = '';
      if (held) return held;
    }
    for (;;) {
      const chunk: unknown = read(size);
      if (chunk === null) {
        if (carry)
          timer = setTimeout(() => {
            flush = true;
            stdin.emit('readable');
          }, ESC_WAIT_MS);
        return null;
      }
      const r = splitMouse(carry + String(chunk));
      carry = r.rest;
      for (const e of r.events) for (const l of listeners) l(e);
      if (r.text) return r.text;
    }
  }) as typeof stdin.read;
  const off = () => stdout.write(OFF);
  stdout.write(ON);
  // A crash must not leave the shell reporting mouse moves as text.
  process.on('exit', off);
  return {
    subscribe(l: MouseListener) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    async pause<T>(f: () => Promise<T>): Promise<T> {
      off();
      try {
        return await f();
      } finally {
        stdout.write(ON);
      }
    },
    dispose() {
      clearTimeout(timer);
      off();
      process.off('exit', off);
      stdin.read = original;
    },
  };
}
