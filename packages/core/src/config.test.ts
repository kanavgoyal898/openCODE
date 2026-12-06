import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, defaultConfig, loadConfig, saveConfig } from './config.js';
import { opencodeHome, opencodePaths } from './paths.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'opencode-cfg-'));

describe('paths', () => {
  it('honours OPENCODE_HOME', () => {
    expect(opencodeHome({ OPENCODE_HOME: '/x/y' })).toBe('/x/y');
    expect(opencodePaths('/x/y').db).toBe('/x/y/opencode.db');
  });
  it('defaults to ~/.opencode', () => {
    expect(opencodeHome({})).toMatch(/\.opencode$/);
  });
});

describe('config', () => {
  it('returns full defaults when the file is missing', () => {
    const c = loadConfig(join(tmp(), 'nope.json'));
    expect(c).toEqual(defaultConfig());
    expect(c.models).toEqual({ triage: 'haiku', plan: 'sonnet', deep: 'opus' });
    expect(c.pollIntervalSec).toBe(300);
    expect(c.defaultFilters.kinds).toEqual(['issue', 'pr']);
  });

  it('fills nested defaults for a partial file', () => {
    const p = join(tmp(), 'config.json');
    writeFileSync(p, JSON.stringify({ budget: { dailyUsd: 2 }, models: { plan: 'opus' } }));
    const c = loadConfig(p);
    expect(c.budget).toEqual({ dailyUsd: 2, perRunUsd: 1, implementRunUsd: 3 });
    expect(c.models).toEqual({ triage: 'haiku', plan: 'opus', deep: 'opus' });
  });

  it('still loads configs written for the removed VS Code extension', () => {
    const p = join(tmp(), 'config.json');
    writeFileSync(p, JSON.stringify({ notifications: { os: false, vscode: false } }));
    expect(loadConfig(p).notifications).toEqual({ os: false });
  });

  it('rejects invalid values with a readable error', () => {
    const p = join(tmp(), 'config.json');
    writeFileSync(p, JSON.stringify({ pollIntervalSec: 5 }));
    expect(() => loadConfig(p)).toThrow(ConfigError);
    expect(() => loadConfig(p)).toThrow(/pollIntervalSec/);
  });

  it('rejects a per-run budget too small to run anything', () => {
    const p = join(tmp(), 'config.json');
    writeFileSync(p, JSON.stringify({ budget: { perRunUsd: 0.005 } }));
    expect(() => loadConfig(p)).toThrow(/at least \$0\.01/);
  });

  it('rejects malformed JSON', () => {
    const p = join(tmp(), 'config.json');
    writeFileSync(p, '{ nope');
    expect(() => loadConfig(p)).toThrow(/Invalid JSON/);
  });

  it('saves atomically with 0600 permissions and round-trips', () => {
    const p = join(tmp(), 'nested', 'config.json');
    const c = { ...defaultConfig(), pollIntervalSec: 120 };
    saveConfig(c, p);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(p, 'utf8')).pollIntervalSec).toBe(120);
    expect(loadConfig(p)).toEqual(c);
  });
});
