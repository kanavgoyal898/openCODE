import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  installService,
  isServiceInstalled,
  launchdPlist,
  restartService,
  serviceFile,
  systemdUnit,
  uninstallService,
  type ServiceHost,
  type ServiceSpec,
} from './service.js';

const spec: ServiceSpec = {
  nodePath: '/opt/node 24/bin/node',
  daemonBin: '/repo/packages/daemon/dist/bin.js',
  path: '/usr/bin:/a&b<c>:/50%',
  opencodeHome: '/Users/me/"oc"',
  logFile: '/Users/me/.opencode/logs/daemon.out',
};

describe('service files', () => {
  it('renders a valid launchd plist with escaped values and no secrets', () => {
    const plist = launchdPlist(spec);
    expect(plist).toContain('<string>/opt/node 24/bin/node</string>');
    expect(plist).toContain('/usr/bin:/a&amp;b&lt;c&gt;:/50%');
    expect(plist).toContain('<key>SuccessfulExit</key>\n      <false/>'); // `daemon stop` sticks
    expect(plist).not.toMatch(/TOKEN/);
    if (process.platform === 'darwin') {
      const f = join(mkdtempSync(join(tmpdir(), 'oc-plist-')), 'x.plist');
      writeFileSync(f, plist);
      expect(() => execFileSync('plutil', ['-lint', f])).not.toThrow();
    }
  });

  it('renders a systemd unit with quoting and % escaping', () => {
    const unit = systemdUnit(spec);
    expect(unit).toContain('ExecStart="/opt/node 24/bin/node" "/repo/packages/daemon/dist/bin.js"');
    expect(unit).toContain('Environment="PATH=/usr/bin:/a&b<c>:/50%%"');
    expect(unit).toContain('Environment="OPENCODE_HOME=/Users/me/\\"oc\\""');
    expect(unit).toContain('Restart=on-failure');
    expect(systemdUnit({ ...spec, nodePath: '/home/u/$node/bin/node' })).toContain(
      'ExecStart="/home/u/$$node/bin/node"',
    );
    expect(systemdUnit({ ...spec, opencodeHome: undefined })).not.toContain('OPENCODE_HOME');
  });

  it('refuses unsupported platforms with a hint', () => {
    expect(() => serviceFile({ platform: 'win32', homedir: '/h' })).toThrow(/opencode daemon start/);
  });
});

describe('install / uninstall', () => {
  const host = (platform: NodeJS.Platform) => {
    const exec = vi.fn<ServiceHost['exec']>(async () => '');
    return {
      platform,
      homedir: mkdtempSync(join(tmpdir(), 'oc-home-')),
      uid: 501,
      exec,
      sleep: async () => {},
    } satisfies ServiceHost;
  };

  it('launchd: writes the plist and bootstraps it; uninstall boots it out', async () => {
    const h = host('darwin');
    const logFile = join(h.homedir, '.opencode/logs/daemon.out');
    await installService({ ...spec, logFile }, h);
    expect(existsSync(join(h.homedir, '.opencode/logs'))).toBe(true); // launchd opens the log itself
    expect(isServiceInstalled(h)).toBe(true);
    await restartService(h);
    expect(h.exec).toHaveBeenLastCalledWith('launchctl', ['kickstart', '-k', 'gui/501/dev.opencode.daemon']);
    const file = await installService({ ...spec, logFile }, h);
    expect(file).toBe(join(h.homedir, 'Library/LaunchAgents/dev.opencode.daemon.plist'));
    expect(readFileSync(file, 'utf8')).toContain('dev.opencode.daemon');
    expect(h.exec).toHaveBeenLastCalledWith('launchctl', ['bootstrap', 'gui/501', file]);
    expect(await uninstallService(h)).toBe(true);
    expect(h.exec).toHaveBeenLastCalledWith('launchctl', ['bootout', 'gui/501/dev.opencode.daemon']);
    expect(existsSync(file)).toBe(false);
    expect(await uninstallService(h)).toBe(false);
  });

  it('systemd: writes the unit and enables it', async () => {
    const h = host('linux');
    const file = await installService({ ...spec, logFile: join(h.homedir, 'logs/daemon.out') }, h);
    expect(file).toBe(join(h.homedir, '.config/systemd/user/opencode-daemon.service'));
    expect(h.exec.mock.calls).toEqual([
      ['systemctl', ['--user', 'daemon-reload']],
      ['systemctl', ['--user', 'enable', 'opencode-daemon.service']],
      ['systemctl', ['--user', 'restart', 'opencode-daemon.service']],
    ]);
    expect(await uninstallService(h)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it('retries a bootstrap that races the bootout, and reports failures readably', async () => {
    const h = host('darwin');
    let fails = 2;
    h.exec.mockImplementation(async (_cmd, args) => {
      if (args[0] === 'bootstrap' && fails-- > 0)
        throw Object.assign(new Error('x'), { stderr: 'Bootstrap failed: 5' });
      return '';
    });
    await installService({ ...spec, logFile: join(h.homedir, 'l/d.out') }, h);
    expect(h.exec.mock.calls.filter(([, a]) => a[0] === 'bootstrap')).toHaveLength(3);

    const l = host('linux');
    l.exec.mockRejectedValue(Object.assign(new Error('x'), { stderr: 'Failed to connect to bus' }));
    await expect(installService({ ...spec, logFile: join(l.homedir, 'l/d.out') }, l)).rejects.toMatchObject({
      name: 'UsageError',
      message: expect.stringMatching(
        /systemctl --user daemon-reload. failed: Failed to connect to bus.*linger/,
      ),
    });
  });
});
