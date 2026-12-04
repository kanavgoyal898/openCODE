import { describe, expect, it, vi } from 'vitest';
import { osNotifier } from './notify.js';

describe('osNotifier', () => {
  it('passes untrusted text as argv to osascript (no script interpolation)', async () => {
    const exec = vi.fn(async () => ({ stdout: '', stderr: '' }));
    await osNotifier('darwin', exec as never)('T "x"', 'body" & do shell script "rm -rf ~"');
    const [cmd, args] = exec.mock.calls[0] as unknown as [string, string[]];
    expect(cmd).toBe('osascript');
    expect(args.slice(-2)).toEqual(['T "x"', 'body" & do shell script "rm -rf ~"']);
    expect(args.filter((a, i) => args[i - 1] === '-e').join('\n')).not.toContain('rm -rf');
  });
  it('uses notify-send on Linux, does nothing elsewhere, and never throws', async () => {
    const exec = vi.fn(async () => {
      throw new Error('no notification daemon');
    });
    await expect(osNotifier('linux', exec as never)('t', 'b')).resolves.toBeUndefined();
    expect(exec).toHaveBeenCalledWith(
      'notify-send',
      ['--app-name=openCODE', '--', 't', 'b'],
      expect.anything(),
    );
    const none = vi.fn();
    await osNotifier('win32', none as never)('t', 'b');
    expect(none).not.toHaveBeenCalled();
  });
});
