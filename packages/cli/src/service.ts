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

/** systemd quoting: double-quoted, with `\\`, `"` escaped and `%` doubled (specifier syntax). */
const sq = (s: string) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;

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
}

export function serviceFile(host: Pick<ServiceHost, 'platform' | 'homedir'>): string {
  if (host.platform === 'darwin')
    return join(host.homedir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  if (host.platform === 'linux') return join(host.homedir, '.config', 'systemd', 'user', SYSTEMD_UNIT);
  throw new UsageError(
    'Installing the daemon as a service is supported on macOS (launchd) and Linux (systemd). ' +
      'Elsewhere, run `opencode daemon start` (the CLI and VS Code also start it on demand).',
  );
}

/** Write the service file and (re)load it. Returns the file written. */
export async function installService(spec: ServiceSpec, host: ServiceHost): Promise<string> {
  const file = serviceFile(host);
  mkdirSync(dirname(file), { recursive: true });
  if (host.platform === 'darwin') {
    const domain = `gui/${host.uid}`;
    await host.exec('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`]).catch(() => ''); // not loaded yet
    writeFileSync(file, launchdPlist(spec), { mode: 0o644 });
    await host.exec('launchctl', ['bootstrap', domain, file]);
  } else {
    writeFileSync(file, systemdUnit(spec), { mode: 0o644 });
    await host.exec('systemctl', ['--user', 'daemon-reload']);
    await host.exec('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT]);
  }
  return file;
}

/** Stop and remove the service. Returns false if it wasn't installed. */
export async function uninstallService(host: ServiceHost): Promise<boolean> {
  const file = serviceFile(host);
  if (!existsSync(file)) return false;
  if (host.platform === 'darwin') {
    await host.exec('launchctl', ['bootout', `gui/${host.uid}/${LAUNCHD_LABEL}`]).catch(() => '');
    rmSync(file, { force: true });
  } else {
    await host.exec('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT]).catch(() => '');
    rmSync(file, { force: true });
    await host.exec('systemctl', ['--user', 'daemon-reload']).catch(() => '');
  }
  return true;
}
