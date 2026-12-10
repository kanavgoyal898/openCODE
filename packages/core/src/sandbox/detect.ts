/**
 * Can this machine sandbox a run? macOS has Seatbelt built in; Linux needs bubblewrap and socat
 * (Claude Code's sandbox uses both). Pure: the file probe is injected.
 */
export type SandboxAvailability = { ok: true } | { ok: false; reason: string; fix: string };

/** Whether an executable exists, by absolute path or on PATH. */
export type ExecutableProbe = (nameOrPath: string) => boolean;

const OFF = 'or run without the sandbox: opencode config set sandbox.enabled off';

export function sandboxAvailability(platform: NodeJS.Platform, has: ExecutableProbe): SandboxAvailability {
  if (platform === 'darwin') {
    if (has('/usr/bin/sandbox-exec')) return { ok: true };
    return { ok: false, reason: 'macOS sandbox-exec is missing', fix: OFF };
  }
  if (platform === 'linux') {
    const missing = ['bwrap', 'socat'].filter((b) => !has(b));
    if (!missing.length) return { ok: true };
    return {
      ok: false,
      reason: `${missing.join(' and ')} not found`,
      fix: `install them (Debian/Ubuntu: sudo apt-get install bubblewrap socat; Fedora: sudo dnf install bubblewrap socat), ${OFF}`,
    };
  }
  return { ok: false, reason: `no sandbox on ${platform} (use macOS, Linux or WSL2)`, fix: OFF };
}
