import { describe, expect, it } from 'vitest';
import { splitMouse } from './mouse.js';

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

  it('leaves a lone escape key alone', () => {
    expect(splitMouse(ESC)).toEqual({ text: ESC, events: [], rest: '' });
  });
});
