import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { render } from 'ink';
import type { DaemonControl } from '../daemon.js';
import { editInEditor } from '../editor.js';
import { Dashboard } from './App.js';
import { installMouse } from './mouse.js';

const execFileAsync = promisify(execFile);

/** Open a GitHub page in the browser. The URL is an argument, never shell text. */
export async function openUrl(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (!/^https:\/\/github\.com\//.test(url)) throw new Error(`Not opening ${url}: only github.com links`);
  const [cmd, args] =
    platform === 'darwin'
      ? ['open', [url]]
      : platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  await execFileAsync(cmd, args, { timeout: 10_000 });
}

/** The full-screen dashboard; resolves when the user quits. */
export async function runDashboard(o: { control: DaemonControl; version: string; env: NodeJS.ProcessEnv }) {
  let first = true;
  const mouse = process.stdin.isTTY ? installMouse(process.stdin, process.stdout) : undefined;
  const instance = render(
    <Dashboard
      version={o.version}
      // Start the daemon on launch; later reconnects only wait for it (so `opencode daemon stop`
      // in another terminal is respected).
      connect={() => {
        const autostart = first;
        first = false;
        return o.control.connect({ autostart });
      }}
      openUrl={(url) => openUrl(url)}
      // The editor gets the terminal without mouse reporting.
      edit={(text, name) =>
        mouse ? mouse.pause(() => editInEditor(text, name, o.env)) : editInEditor(text, name, o.env)
      }
      mouse={mouse?.subscribe}
      bell={() => process.stdout.write('\x07')}
    />,
    { alternateScreen: true },
  );
  try {
    await instance.waitUntilExit();
  } finally {
    mouse?.dispose();
  }
}
