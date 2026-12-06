import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { UsageError } from './refs.js';

/** Runs the daemon at login, restarting it only if it crashes (so `daemon stop` still works). */
export interface ServiceSpec {
  nodePath: string;
  daemonBin: string;
  /** PATH for the daemon: it runs `git`, `gh` and `claude`. Never a token (AGENTS.md §6.5). */
  path: string;
  /** OPENCODE_HOME, when not the default. */
  opencodeHome?: string;
  logFile: string;
}

export const LAUNCHD_LABEL = 'dev.opencode.daemon';
export const SYSTEMD_UNIT = 'opencode-daemon.service';

const xml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function launchdPlist(spec: ServiceSpec): string {
  const env = { PATH: spec.path, ...(spec.opencodeHome ? { OPENCODE_HOME: spec.opencodeHome } : {}) };
  const envXml = Object.entries(env)
    .map(([k, v]) => `      <key>${xml(k)}</key>\n      <string>${xml(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(spec.nodePath)}</string>
      <string>${xml(spec.daemonBin)}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>StandardOutPath</key>
    <string>${xml(spec.logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(spec.logFile)}</string>
  </dict>
</plist>
`;
}

/** systemd quoting: double-quoted, `\\` and `"` escaped, `%` and `$` doubled (specifiers, variables). */
const sq = (s: string) =>
  `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', '$$$$')}"`;

export function systemdUnit(spec: ServiceSpec): string {
  const env = [`Environment=${sq(`PATH=${spec.path}`)}`];
  if (spec.opencodeHome) env.push(`Environment=${sq(`OPENCODE_HOME=${spec.opencodeHome}`)}`);
  return `[Unit]
Description=openCODE daemon (watches GitHub repos; drafts plans with Claude Code)

[Service]
ExecStart=${sq(spec.nodePath)} ${sq(spec.daemonBin)}
${env.join('\n')}
Restart=on-failure
RestartSec=30
StandardOutput=append:${spec.logFile.replaceAll('%', '%%')}
StandardError=append:${spec.logFile.replaceAll('%', '%%')}

[Install]
WantedBy=default.target
`;
}

export interface ServiceHost {
  platform: NodeJS.Platform;
  homedir: string;
  uid: number;
  /** Run a command; rejects on a non-zero exit. */
  exec: (cmd: string, args: string[]) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

/** Run a service-manager command, turning a failure into a readable error. */
async function sh(host: ServiceHost, cmd: string, args: string[]): Promise<string> {
  try {
    return await host.exec(cmd, args);
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    const detail = (e.stderr || e.message || String(err)).trim().split('\n').slice(-3).join(' ');
    const hint =
      cmd === 'systemctl'
        ? ' Is a systemd user session running? (Over SSH, try `loginctl enable-linger`.)'
        : '';
    throw new UsageError(`\`${cmd} ${args.join(' ')}\` failed: ${detail}.${hint}`);
  }
}

const quiet = (host: ServiceHost, cmd: string, args: string[]) => host.exec(cmd, args).catch(() => '');

/** Whether the service file is installed. */
export function isServiceInstalled(host: Pick<ServiceHost, 'platform' | 'homedir'>): boolean {
  if (host.platform !== 'darwin' && host.platform !== 'linux') return false;
  return existsSync(serviceFile(host));
}

/** (Re)start the installed service, so the daemon stays under launchd/systemd supervision. */
export async function restartService(host: ServiceHost): Promise<void> {
  if (host.platform === 'darwin') {
    await sh(host, 'launchctl', ['kickstart', '-k', `gui/${host.uid}/${LAUNCHD_LABEL}`]);
  } else {
    await sh(host, 'systemctl', ['--user', 'restart', SYSTEMD_UNIT]);
  }
}

export function serviceFile(host: Pick<ServiceHost, 'platform' | 'homedir'>): string {
  if (host.platform === 'darwin')
    return join(host.homedir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  if (host.platform === 'linux') return join(host.homedir, '.config', 'systemd', 'user', SYSTEMD_UNIT);
  throw new UsageError(
    'Installing the daemon as a service is supported on macOS (launchd) and Linux (systemd). ' +
      'Elsewhere, run `opencode daemon start` (the CLI and the dashboard also start it on demand).',
  );
}

/** Write the service file and (re)load it. Returns the file written. */
export async function installService(spec: ServiceSpec, host: ServiceHost): Promise<string> {
  const file = serviceFile(host);
  mkdirSync(dirname(file), { recursive: true });
  // The service manager opens the log itself, before the daemon could create its directory.
  mkdirSync(dirname(spec.logFile), { recursive: true, mode: 0o700 });
  if (host.platform === 'darwin') {
    const domain = `gui/${host.uid}`;
    const job = `${domain}/${LAUNCHD_LABEL}`;
    await quiet(host, 'launchctl', ['bootout', job]); // fails if not loaded yet
    writeFileSync(file, launchdPlist(spec), { mode: 0o644 });
    // bootout can return before the job is gone; bootstrap then fails with EIO, so retry.
    const sleep = host.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 1; ; attempt++) {
      try {
        await sh(host, 'launchctl', ['bootstrap', domain, file]);
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(500 * attempt);
      }
    }
  } else {
    writeFileSync(file, systemdUnit(spec), { mode: 0o644 });
    await sh(host, 'systemctl', ['--user', 'daemon-reload']);
    await sh(host, 'systemctl', ['--user', 'enable', SYSTEMD_UNIT]);
    await sh(host, 'systemctl', ['--user', 'restart', SYSTEMD_UNIT]); // pick up a changed unit
  }
  return file;
}

/** Stop and remove the service. Returns false if it wasn't installed. */
export async function uninstallService(host: ServiceHost): Promise<boolean> {
  const file = serviceFile(host);
  if (!existsSync(file)) return false;
  if (host.platform === 'darwin') {
    await quiet(host, 'launchctl', ['bootout', `gui/${host.uid}/${LAUNCHD_LABEL}`]);
    rmSync(file, { force: true });
  } else {
    await quiet(host, 'systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT]);
    rmSync(file, { force: true });
    await quiet(host, 'systemctl', ['--user', 'daemon-reload']);
  }
  return true;
}
