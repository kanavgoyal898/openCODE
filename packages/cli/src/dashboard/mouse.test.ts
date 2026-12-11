import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installMouse, splitMouse, type MouseEvent } from './mouse.js';

const ESC = '\x1b';

describe('splitMouse', () => {
  it('passes keys through untouched', () => {
    expect(splitMouse(`j${ESC}[Bq`)).toEqual({ text: `j${ESC}[Bq`, events: [], rest: '' });
  });

  it('takes out presses, drags and releases of the left button', () => {
    const r = splitMouse(`${ESC}[<0;31;5Mx${ESC}[<32;35;6M${ESC}[<0;35;6m`);
    expect(r.text).toBe('x');
    expect(r.events).toEqual([
      { type: 'press', button: 0, x: 31, y: 5 },
      { type: 'drag', button: 0, x: 35, y: 6 },
      { type: 'release', button: 0, x: 35, y: 6 },
    ]);
  });

  it('turns the scroll wheel into arrow keys, as the terminal does without mouse reporting', () => {
    expect(splitMouse(`${ESC}[<64;10;10M${ESC}[<65;10;10M`)).toEqual({
      text: `${ESC}[A${ESC}[B`,
      events: [],
      rest: '',
    });
  });

  it('keeps a report cut off at the end of the chunk for the next one', () => {
    const a = splitMouse(`k${ESC}[<0;3`);
    expect(a).toEqual({ text: 'k', events: [], rest: `${ESC}[<0;3` });
    expect(splitMouse(`${a.rest}1;5M`).events).toEqual([{ type: 'press', button: 0, x: 31, y: 5 }]);
  });

  it('keeps an escape at the end for the next chunk too, as it may start a report', () => {
    expect(splitMouse(`j${ESC}`)).toEqual({ text: 'j', events: [], rest: ESC });
    expect(splitMouse(`${ESC}[`)).toEqual({ text: '', events: [], rest: `${ESC}[` });
    expect(splitMouse(`${ESC}[<0;31;5M`).events).toHaveLength(1);
  });
});

/** A stdin whose `read()` hands out the queued chunks one at a time. */
class FakeStdin extends EventEmitter {
  chunks: string[] = [];
  read = () => this.chunks.shift() ?? null;
  send(s: string) {
    this.chunks.push(s);
    this.emit('readable');
  }
}

describe('installMouse', () => {
  afterEach(() => vi.useRealTimers());

  function setup() {
    const stdin = new FakeStdin();
    const writes: string[] = [];
    const mouse = installMouse(
      stdin as unknown as NodeJS.ReadStream,
      { write: (s: string) => writes.push(s) } as unknown as NodeJS.WriteStream,
    );
    const events: MouseEvent[] = [];
    mouse.subscribe((e) => events.push(e));
    /** What Ink would read: every chunk until `read()` returns null. */
    const keys: string[] = [];
    stdin.on('readable', () => {
      for (let c; (c = stdin.read()) !== null;) keys.push(c);
    });
    return { stdin, mouse, events, keys, writes };
  }

  it('joins a report split right after its escape, so no part of it reaches Ink as keys', () => {
    const { stdin, mouse, events, keys } = setup();
    stdin.send(`j${ESC}`);
    stdin.send('[<32;40;6M');
    stdin.send(`k${ESC}[`);
    stdin.send('<0;40;6m');
    expect(keys.join('')).toBe('jk');
    expect(events.map((e) => e.type)).toEqual(['drag', 'release']);
    mouse.dispose();
  });

  it('gives a lone escape key to Ink after a short wait', () => {
    vi.useFakeTimers();
    const { stdin, mouse, keys } = setup();
    stdin.send(ESC);
    expect(keys).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(keys).toEqual([ESC]);
    mouse.dispose();
  });
});
