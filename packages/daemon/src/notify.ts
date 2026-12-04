import { run } from '@opencode/core';

export type Notifier = (title: string, body: string) => Promise<void>;

/**
 * Best-effort desktop notification (macOS `osascript`, Linux `notify-send`); failures are
 * ignored. Title and body travel as argv, never interpolated into a script, so issue titles
 * can't inject AppleScript.
 */
export function osNotifier(platform: NodeJS.Platform = process.platform, exec: typeof run = run): Notifier {
  return async (title, body) => {
    const t = title.slice(0, 120);
    const b = body.slice(0, 400);
    try {
      if (platform === 'darwin') {
        await exec(
          'osascript',
          [
            '-e',
            'on run argv',
            '-e',
            'display notification (item 2 of argv) with title (item 1 of argv)',
            '-e',
            'end run',
            t,
            b,
          ],
          { timeout: 10_000 },
        );
      } else if (platform === 'linux') {
        await exec('notify-send', ['--app-name=openCODE', '--', t, b], { timeout: 10_000 });
      }
    } catch {
      // no notification daemon / permission: not worth failing anything over
    }
  };
}
