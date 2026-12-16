import chalk from 'chalk';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { render } from 'ink';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { stripAnsi } from '../format.js';
import {
  issues,
  outputs,
  posted,
  startFakeDaemon,
  threadComments,
  threadDelayMs,
  timelineEvents,
  type FakeDaemon,
} from '../testing/fake-daemon.js';
import {
  BudgetExceededError,
  ClaudeRunError,
  PlanOutputSchema,
  ProfileOutputSchema,
  schema,
  STOPPED_MESSAGE,
  TriageOutputSchema,
} from '@opencode/core';
import { checksHash, RpcError, RpcErrorCode } from '@opencode/core/rpc';

const { items } = schema;
import { confirmContent, Dashboard, window, withRef } from './App.js';
import type { Confirm } from './state.js';
import type { Conn } from './data.js';
import type { MouseEvent, MouseListener } from './mouse.js';

// ---------------------------------------------------------------- a fake terminal

/** Any terminal control sequence (cursor moves, erases), not just colours. */
const CSI = new RegExp(`${String.fromCharCode(27)}\\[[^a-zA-Z]*[a-zA-Z]`, 'g');

class FakeStdout extends EventEmitter {
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
  }
  isTTY = true;
  frame = '';
  /** The last full frame (control-only writes, like the clear before $EDITOR, are skipped). */
  write = (s: string, done?: () => void) => {
    if (stripAnsi(s).replace(CSI, '').trim()) this.frame = s;
    done?.(); // Ink waits on the callback before redrawing after $EDITOR
    return true;
  };
}
class FakeStdin extends EventEmitter {
  isTTY = true;
  private data: string | null = null;
  setEncoding() {}
  setRawMode() {}
  resume() {}
  pause() {}
  ref() {}
  unref() {}
  read = () => {
    const d = this.data;
    this.data = null;
    return d;
  };
  press(s: string) {
    this.data = s;
    this.emit('readable');
  }
}

const KEY = {
  down: '\x1b[B',
  up: '\x1b[A',
  right: '\x1b[C',
  left: '\x1b[D',
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  backspace: '\x7f',
  pageDown: '\x1b[6~',
};

let daemon: FakeDaemon;
let conns: Conn[];
beforeEach(async () => {
  daemon = await startFakeDaemon();
  conns = [];
});
afterEach(async () => {
  for (const c of conns) c.close();
  await daemon.stop();
});

function mount(
  o: {
    columns?: number;
    rows?: number;
    edit?: (t: string) => Promise<string>;
    mouse?: (l: MouseListener) => () => void;
  } = {},
) {
  const stdout = new FakeStdout(o.columns ?? 140, o.rows ?? 40);
  const stdin = new FakeStdin();
  const openUrl = vi.fn(async () => {});
  const app = render(
    <Dashboard
      version="9.9.9"
      connect={async () => {
        const c = await daemon.control.connect();
        conns.push(c);
        return c;
      }}
      openUrl={openUrl}
      edit={o.edit ?? (async (t) => t)}
      seenAfterMs={20}
      threadAfterMs={20}
      reconnectMs={20}
      mouse={o.mouse}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  const screen = () => stripAnsi(stdout.frame);
  /** Wait until the screen shows `text` (the daemon answers asynchronously). */
  const waitFor = async (text: string | RegExp, ms = 8000) => {
    const t0 = Date.now();
    for (;;) {
      const s = screen();
      if (typeof text === 'string' ? s.includes(text) : text.test(s)) return s;
      if (Date.now() - t0 > ms) throw new Error(`Timed out waiting for ${String(text)}. Screen:\n${s}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      stdin.press(k);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  /** Every key at once, with no time to render in between: a paste, or a slow machine. */
  const burst = (...keys: string[]) => {
    for (const k of keys) stdin.press(k);
  };
  return { app, screen, waitFor, press, burst, openUrl, stdout };
}

/** Watch the fixture repo and wait for its first poll (2 issues and 1 PR land in the backlog). */
async function addRepo() {
  const c = await daemon.control.connect();
  await c.call('repos.add', { owner: 'octo', name: 'repo' });
  c.close();
  await daemon.settle();
}

// End-to-end runs drive a real daemon: give them room on a loaded CI machine.
describe('dashboard (end-to-end over RPC)', { timeout: 30_000 }, () => {
  it('starts empty, then shows a repo the user adds from the dashboard', async () => {
    const ui = mount();
    await ui.waitFor('● connected');
    await ui.waitFor('Press n to watch one.');
    await ui.press('n', ...'octo/repo', KEY.enter);
    await ui.waitFor('Watching octo/repo');
    await daemon.settle();
    const s = await ui.waitFor(/Issues 2\s+Pull requests 1/);
    expect(s).toContain('octo/repo');
    expect(s).toContain('▸ Backlog (2)');
    ui.app.unmount();
  });

  it("shows the Claude plan's remaining usage in the header and the spend view (c)", async () => {
    daemon.svc.keepLimits({
      windows: [
        { name: 'five_hour', usedFraction: 0.25, resetsAt: null, status: 'allowed' },
        { name: 'seven_day', usedFraction: 0.5, resetsAt: null, status: 'allowed' },
      ],
      status: 'allowed',
      usingOverage: false,
      observedAt: new Date().toISOString(),
    });
    const ui = mount();
    await ui.waitFor('● connected');
    await ui.waitFor(/Claude 5-hour █+░+ 75% left · Weekly █+░+ 50% left/);
    await ui.press('c');
    await ui.waitFor(/5-hour\s+█+░+\s+75% left/);
    await ui.waitFor(/Weekly\s+█+░+\s+50% left/);
    ui.app.unmount();
  });

  it('browses tabs and groups, shows details, and marks the item seen', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    // Row 0 is "Nothing needs a look", then Backlog: open it.
    await ui.press(KEY.down, KEY.enter);
    await ui.waitFor('▾ Backlog (2)');
    await ui.press(KEY.down);
    let s = await ui.waitFor('Docs typo');
    expect(s).toContain('Crash on');
    // The newest activity is first: #2 Docs typo.
    s = await ui.waitFor('p  plan this item (P with the deep model)');
    expect(s).toContain('octo/repo#2');

    await ui.press(KEY.down);
    await ui.waitFor('[bug] [good first issue]');

    await ui.press(KEY.tab);
    await ui.waitFor('▸ Backlog (1)');
    await ui.press(KEY.down, KEY.enter, KEY.down);
    await ui.waitFor('[dependencies]'); // #3's details: it is selected
    await ui.press('g');
    await vi.waitFor(() => expect(ui.openUrl).toHaveBeenCalledWith('https://github.com/octo/repo/issues/3'));
    ui.app.unmount();
  });

  it("shows an item's description (escapes made visible) and when the repo was polled", async () => {
    const docs = issues.find((i) => i.number === 2)!;
    docs.body = '## Where\n\nThe **README** says \x1b[31mteh\x1b[0m.';
    try {
      await addRepo();
      const ui = mount();
      const s0 = await ui.waitFor('▸ Backlog (2)');
      expect(s0).toMatch(/octo\/repo {2}· {2}polled (just now|\d+m ago)/);
      await ui.press(KEY.down, KEY.enter, KEY.down);
      const s = await ui.waitFor('Description');
      expect(s).toContain('Where');
      expect(s).toContain('The README says');
      expect(s).toContain('\\u{1b}[31mteh'); // shown, not interpreted
      ui.app.unmount();
    } finally {
      delete docs.body;
    }
  });

  it("shows an item's comments, the latest first few, and all of them with C", async () => {
    const at = (n: number) => `2026-01-0${n}T00:00:00Z`;
    const comment = (id: number, body: string, login = 'bob', type = 'User') => ({
      id,
      body,
      created_at: at(Math.min(id, 9)),
      updated_at: at(Math.min(id, 9)),
      user: { login, type },
      author_association: 'CONTRIBUTOR',
    });
    threadComments[2] = [
      comment(1, 'The oldest comment'),
      comment(2, 'second'),
      comment(3, 'third'),
      comment(4, 'Deploy preview ready', 'netlify[bot]', 'Bot'),
      comment(5, 'fifth'),
      comment(6, 'evil \x1b[2J\rtext'),
      comment(7, 'I can take this'),
    ];
    try {
      await addRepo();
      const ui = mount({ rows: 60 });
      await ui.waitFor('▸ Backlog (2)');
      await ui.press(KEY.down, KEY.enter, KEY.down);
      let s = await ui.waitFor('… 2 earlier comments (C shows all)');
      expect(s).toContain('Comments  ·  7');
      expect(s).toContain('I can take this');
      expect(s).toContain('bob (contributor)');
      // A bot is one (wrapped) line: header and its text, no indented body. Where it wraps depends
      // on the detail's width; a wrapped part starts at the pane's edge ('│ '), not indented.
      expect(s).toMatch(
        /netlify\[bot\] \(contributor\) {2}· {2}bot {2}·[^\n]*?(?: |\s*│\n[^\n]*│ )Deploy(?: |\s*│\n[^\n]*│ )preview ready/,
      );
      expect(s).toContain('evil \\u{1b}[2J'); // shown, not interpreted
      expect(s).not.toContain('The oldest comment');
      await ui.press(KEY.right, 'C');
      s = await ui.waitFor('C shows fewer');
      await ui.press('C');
      await ui.waitFor('… 2 earlier comments (C shows all)');
      ui.app.unmount();
    } finally {
      delete threadComments[2];
    }
  });

  it('shows the issues and PRs that mention an item, and the ones it mentions', async () => {
    const ref = (number: number, title: string, repo: string, pr: boolean) => ({
      event: 'cross-referenced',
      source: {
        issue: {
          number,
          title,
          state: 'open',
          html_url: `https://github.com/${repo}/${pr ? 'pull' : 'issues'}/${number}`,
          repository: { full_name: repo },
          ...(pr ? { pull_request: { merged_at: '2026-01-04T00:00:00Z' } } : {}),
        },
      },
    });
    timelineEvents[2] = [{ event: 'labeled' }, ref(9, 'Fix the docs \x1b[2J', 'other/app', true)];
    threadComments[2] = [
      {
        id: 1,
        body: 'Same as #1',
        created_at: '2026-01-03T00:00:00Z',
        updated_at: '2026-01-03T00:00:00Z',
        user: { login: 'bob', type: 'User' },
        author_association: 'NONE',
      },
    ];
    try {
      await addRepo();
      const ui = mount({ rows: 60 });
      await ui.waitFor('▸ Backlog (2)');
      await ui.press(KEY.down, KEY.enter, KEY.down);
      const s = await ui.waitFor('Linked  ·  2');
      expect(s).toMatch(
        /PR {4}other\/app#9 {2}merged {2}Fix the docs \\u\{1b\}\[2J {2}·[\s│]*mentions[\s│]*this/,
      );
      expect(s).not.toContain('\x1b[2J'); // shown, not interpreted
      expect(s).toMatch(/Issue #1 {2}open {4}Crash on start {2}· {2}mentioned here/); // from the local store
      ui.app.unmount();
    } finally {
      delete timelineEvents[2];
      delete threadComments[2];
    }
  });

  it('never shows a late reply for an item the cursor has left', async () => {
    const comment = (id: number, body: string) => ({
      id,
      body,
      created_at: '2026-01-05T00:00:00Z',
      updated_at: '2026-01-05T00:00:00Z',
      user: { login: 'bob', type: 'User' },
    });
    threadComments[1] = [comment(1, 'Slow thread')];
    threadComments[2] = [comment(2, 'Fast thread')];
    threadDelayMs[1] = 400;
    try {
      await addRepo();
      const ui = mount();
      await ui.waitFor('▸ Backlog (2)');
      await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down); // #1: its slow fetch starts
      await ui.waitFor('Loading comments…');
      await new Promise((r) => setTimeout(r, 150)); // past the rest delay: #1's fetch is in flight
      await ui.press(KEY.up); // #2, answered at once
      await ui.waitFor('Fast thread');
      await new Promise((r) => setTimeout(r, 600)); // #1's reply arrives meanwhile
      expect(ui.screen()).toContain('Fast thread');
      expect(ui.screen()).not.toContain('Loading comments…');
      ui.app.unmount();
    } finally {
      delete threadComments[1];
      delete threadComments[2];
      delete threadDelayMs[1];
    }
  });

  it('reproduces a planned issue with b, only after y', async () => {
    await addRepo();
    const ui = mount({ rows: 60 });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    await ui.press('b');
    await ui.waitFor('Plan this issue first (p)');
    await ui.press('p');
    await ui.waitFor('Plan ready');
    await ui.waitFor('b  reproduce the bug first'); // the detail pane has the plan now
    await ui.press('b');
    const dialog = await ui.waitFor('Reproduce octo/repo#1 before fixing it?');
    expect(dialog).toContain('Sandboxed: writes only inside the worktree');
    expect(dialog).not.toContain('installs the dependencies'); // no setup step known here
    await ui.press('n'); // cancelled: nothing runs
    await ui.waitFor('tab issues/PRs');
    expect(daemon.runner.mock.calls.some(([o]) => o.prompt.includes('Reproduce the problem'))).toBe(false);
    await ui.press('b');
    await ui.waitFor('Reproduce octo/repo#1 before fixing it?');
    await ui.press('y');
    await ui.waitFor(/Reproduced \(\$0\.05\)/);
    const s = await ui.waitFor('reproduced: the command fails with the reported'); // wraps
    expect(s).toContain('sh repro.sh  (exit 1)'); // openCODE really ran it
    const reproRuns = () =>
      daemon.runner.mock.calls.filter(([o]) => o.prompt.includes('Reproduce the problem')).length;
    expect(reproRuns()).toBe(1);
    // Regression: again with nothing changed, y lets the cache answer for free…
    await ui.press('b');
    await ui.waitFor('F  run Claude again');
    await ui.press('y');
    await ui.waitFor(/Reproduced \(from cache, \$0\)/);
    expect(reproRuns()).toBe(1);
    // …and only F forces a new run.
    await ui.press('b');
    await ui.waitFor('Reproduce again octo/repo#1 before fixing it?');
    await ui.press('F');
    await ui.waitFor(/Reproduced \(\$0\.05\)/);
    expect(reproRuns()).toBe(2);
    // Implementing keeps the confirmed test: the dialog says openCODE runs it afterwards.
    await ui.press('i');
    await ui.waitFor('reproduction: sh repro.sh');
    await ui.press('n');
    ui.app.unmount();
  });

  it('+ stages instructions for the next run: shown, confirmed in the dialog, sent once, then cleared', async () => {
    await addRepo();
    const ui = mount({ edit: async () => 'Keep the change small.\nNo new dependencies.\n' });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    await ui.press('+');
    let s = await ui.waitFor('Your instructions for the next run');
    expect(s).toContain('Keep the change small.');
    // The dialog shows exactly what Claude will get, and y sends that.
    await ui.press('i');
    s = await ui.waitFor('Your instructions for this run');
    expect(s).toContain('  Keep the change small.');
    expect(s).toContain('  No new dependencies.');
    await ui.press('y');
    await ui.waitFor('Implemented on opencode/issue-1');
    const implement = daemon.runner.mock.calls.find(([o]) => o.prompt.includes('<approved_plan>'));
    expect(implement![0].prompt).toContain(
      '<contributor_instructions>\nKeep the change small.\nNo new dependencies.\n</contributor_instructions>',
    );
    // One-off: gone once the run succeeded.
    await ui.waitFor(/^(?![\s\S]*Your instructions for the next run)[\s\S]*Implemented on/);
    ui.app.unmount();
  });

  it('- clears staged instructions, and a failed run keeps them for the retry', async () => {
    await addRepo();
    const ui = mount({ edit: async () => 'Is it a regression?' });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    // - clears without a run.
    await ui.press('+');
    await ui.waitFor('Your instructions for the next run');
    await ui.press('-');
    await ui.waitFor('Cleared your instructions for octo/repo#1.');
    expect(ui.screen()).not.toContain('Your instructions for the next run');
    // A failed run keeps them; the retry uses them, then they go.
    await ui.press('+');
    await ui.waitFor('Your instructions for the next run');
    daemon.runner.mockRejectedValueOnce(new Error('claude is down'));
    await ui.press('t');
    await ui.waitFor('Internal error'); // a plain Error from the fake runner
    expect(ui.screen()).toContain('Is it a regression?');
    await ui.press('t');
    await ui.waitFor('octo/repo#1: ');
    expect(daemon.runner.mock.calls.at(-1)![0].prompt).toContain('Is it a regression?');
    await ui.waitFor(/^(?![\s\S]*Your instructions for the next run)/);
    ui.app.unmount();
  });

  it('sends staged instructions to one run only: a second key while it runs is refused', async () => {
    await addRepo();
    const ui = mount({ edit: async () => 'Is it a regression?' });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('+');
    await ui.waitFor('Your instructions for the next run');
    const real = daemon.runner.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      await held;
      return real(o);
    });
    await ui.press('t');
    await ui.waitFor('Triaging octo/repo#1 with your instructions');
    await ui.press('p'); // refused ("Still working on octo/repo#1", under the busy line)
    await new Promise((r) => setTimeout(r, 300));
    release();
    await ui.waitFor('octo/repo#1: ');
    await new Promise((r) => setTimeout(r, 300));
    const asked = daemon.runner.mock.calls.filter(([o]) => o.prompt.includes('Is it a regression?'));
    expect(asked).toHaveLength(1);
    expect(daemon.runner.mock.calls.some(([o]) => o.schema === PlanOutputSchema)).toBe(false);
    ui.app.unmount();
  });

  it('refuses an action on an item while a job asked for elsewhere runs on it, and says why', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    const real = daemon.runner.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    daemon.runner.mockImplementationOnce(async (o) => (await held, real(o)));
    // Another client (`opencode plan octo/repo#1` in a terminal) asks first.
    const cli = await daemon.control.connect();
    conns.push(cli);
    const id = daemon.h.db
      .select()
      .from(items)
      .all()
      .find((i) => i.number === 1 && i.kind === 'issue')!.id;
    const plan = cli.call('analyze.plan', { itemId: id });
    await new Promise((r) => setTimeout(r, 100));
    await ui.press('t');
    await ui.waitFor('already has a job you asked for (plan)');
    expect(ui.screen()).not.toContain('Triaging octo/repo#1');
    release();
    await plan;
    // Once it ended, the item takes the dashboard's action.
    const triages = () => daemon.runner.mock.calls.filter(([o]) => o.schema === TriageOutputSchema).length;
    const before = triages();
    await ui.press(KEY.esc, 't');
    for (let t0 = Date.now(); triages() === before && Date.now() - t0 < 3_000;)
      await new Promise((r) => setTimeout(r, 15));
    expect(triages()).toBe(before + 1);
    ui.app.unmount();
  });

  it('another item can be acted on while one runs; the busy item refuses a second key', async () => {
    await addRepo();
    daemon.notifications(); // the daemon's phases (job.progress) reach the dashboard
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    const real = daemon.runner.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inClaude = new Promise<void>((r) => (started = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      started();
      await held;
      return real(o);
    });
    await ui.press('p');
    await inClaude;
    let s = await ui.waitFor('X  stop it');
    expect(s).toContain('Planning octo/repo#1');
    // The daemon's phases (job.progress) show, in the detail and the busy line: the held run is
    // the first Claude call, which builds the repo profile.
    s = await ui.waitFor(
      /⋯ Planning octo\/repo#1 \(this can take a few minutes\) · building the repo profile · \d+s…/,
    );
    expect(s).toContain('repo profile…'); // the detail's Running line (wrapped; the busy line ends in s…)
    const calls = daemon.runner.mock.calls.length;
    await ui.press('t'); // the same item: refused, and said beside the busy line
    s = await ui.waitFor('Still working on octo/repo#1.');
    expect(s).toContain('⋯ Planning octo/repo#1');
    await ui.press('i'); // nor can a dialog open on a plan that is changing
    await new Promise((r) => setTimeout(r, 300));
    expect(ui.screen()).not.toContain('y  implement');
    expect(daemon.runner.mock.calls.length).toBe(calls);
    // Another item meanwhile: the dashboard takes it (the daemon queues it behind the plan, as it
    // runs one Claude job per repo at a time), and both finish.
    await ui.press(KEY.up);
    await ui.waitFor('#2  ·  issue');
    await ui.press('t');
    await ui.waitFor('⋯ Triaging octo/repo#2');
    // Queued behind #1's plan (one Claude job per repo at a time); short beside a toast.
    expect(ui.screen()).toMatch(
      /⋯ Triaging octo\/repo#2 · waiting for its turn · \d+s… \(\+1( more running)?\)/,
    );
    release();
    await ui.waitFor(/^(?![\s\S]*⋯ )/); // nothing runs any more
    expect(daemon.runner.mock.calls.some(([o]) => o.prompt.includes('Docs typo'))).toBe(true);
    ui.app.unmount();
  });

  it('while an item runs, a dialog it prepares never replaces an open one, and its repo is not removed', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    // Preparing the implement dialog of #1 answers late: meanwhile #2's stop dialog opens.
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: unknown) => {
      if (method === 'implement.checks') await new Promise((r) => setTimeout(r, 400));
      return call(method, params);
    }) as typeof c.call;
    await ui.press('i');
    await ui.press(KEY.down, KEY.down); // #1 is at the top now; #2 is still in the Backlog
    await ui.waitFor('#2  ·  issue');
    await ui.press('X');
    await ui.waitFor('Stop the Claude work on octo/repo#2?');
    await new Promise((r) => setTimeout(r, 700)); // #1's dialog is ready now
    const s = ui.screen();
    expect(s).toContain('Stop the Claude work on octo/repo#2?'); // still the dialog the user reads
    expect(s).not.toContain('y  implement');
    await ui.press('n');
    await ui.waitFor('Not opened while another dialog is open: select octo/repo#1 and press i again.');
    // A run on #1: its repo can't be removed under it.
    const real = daemon.runner.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      await held;
      return real(o);
    });
    await ui.press(KEY.up, KEY.up);
    await ui.waitFor('#1  ·  issue');
    await ui.press('t');
    await ui.waitFor('⋯ Triaging octo/repo#1');
    await ui.press(KEY.left, 'R');
    await ui.waitFor('Still working on octo/repo#1: wait for it, or stop it (X) first.');
    expect(ui.screen()).not.toContain('Stop watching octo/repo?');
    release();
    await ui.waitFor(/^(?![\s\S]*⋯ )/);
    ui.app.unmount();
  });

  it('e on a busy item refuses before the editor opens; a repo being removed takes no new run', async () => {
    await addRepo();
    const edit = vi.fn(async (t: string) => `${t} edited`);
    const ui = mount({ edit });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    const real = daemon.runner.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      await held;
      return real(o);
    });
    await ui.press('t');
    await ui.waitFor('⋯ Triaging octo/repo#1');
    await ui.press('e'); // the draft of a busy item: no editor, so no edit is lost
    await ui.waitFor('Still working on octo/repo#1.');
    expect(edit).not.toHaveBeenCalled();
    release();
    await ui.waitFor(/^(?![\s\S]*⋯ )/);
    // Removing the repo takes a moment: an item of it takes no new run meanwhile.
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: unknown) => {
      if (method === 'repos.remove') await new Promise((r) => setTimeout(r, 500));
      return call(method, params);
    }) as typeof c.call;
    await ui.press(KEY.left, 'R');
    await ui.waitFor('Stop watching octo/repo?');
    const calls = daemon.runner.mock.calls.length;
    await ui.press('y', KEY.right, 't');
    await ui.waitFor('Removing octo/repo: wait for it to finish.');
    expect(daemon.runner.mock.calls.length).toBe(calls);
    ui.app.unmount();
  });

  it('a busy item opens no dialog, and a late view never replaces an open dialog', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    const real = daemon.runner.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      await held;
      return real(o);
    });
    await ui.press('t');
    await ui.waitFor('⋯ Triaging octo/repo#1');
    for (const key of ['a', 'd', 'Z', 'r']) {
      await ui.press(key); // refused before the dialog or prompt opens, not after y or enter
      await ui.waitFor('Still working on octo/repo#1.');
      expect(ui.screen()).not.toMatch(/Post this|Discard draft|Undo the latest|How should the plan change/);
    }
    release();
    await ui.waitFor(/^(?![\s\S]*⋯ )/);
    // Spend answers late: the dialog opened meanwhile stays.
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: unknown) => {
      if (method === 'cost.summary') await new Promise((r) => setTimeout(r, 400));
      return call(method, params);
    }) as typeof c.call;
    await ui.press('c', 'd');
    await ui.waitFor('Discard draft #');
    await new Promise((r) => setTimeout(r, 700));
    expect(ui.screen()).toContain('Discard draft #');
    expect(ui.screen()).not.toContain('Claude spend');
    await ui.press('n');
    await ui.waitFor('Not opened while another dialog is open: press c again.');
    ui.app.unmount();
  });

  it('repo actions wait for a removal; a slow poll blocks neither its items nor other keys', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    const c = conns[0]!;
    const call = c.call.bind(c);
    let slow = '';
    c.call = (async (method: string, params?: unknown) => {
      if (method === slow) await new Promise((r) => setTimeout(r, 500));
      return call(method, params);
    }) as typeof c.call;
    // A poll in progress: the repo can't be removed under it, but its items still take keys.
    slow = 'repos.poll';
    await ui.press(KEY.left, 'u');
    await ui.waitFor('⋯ Polling octo/repo');
    await ui.press('R');
    await ui.waitFor('Still working on octo/repo: wait for it, or stop it (X) first.');
    expect(ui.screen()).not.toContain('Stop watching octo/repo?');
    await ui.press(KEY.right, KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('t');
    // In the detail, not the toast: the poll may end later and its message replace the triage's.
    await ui.waitFor('Triage  ·  haiku');
    await ui.waitFor(/^(?![\s\S]*⋯ )/);
    // A removal in progress: the repo takes no poll or pause meanwhile.
    slow = 'repos.remove';
    await ui.press(KEY.left, 'R');
    await ui.waitFor('Stop watching octo/repo?');
    await ui.press('y', ' ');
    await ui.waitFor('Still working on octo/repo.');
    await ui.waitFor('Stopped watching octo/repo.');
    const after = await daemon.control.connect();
    expect(await after.call<unknown[]>('repos.list')).toEqual([]);
    after.close();
    ui.app.unmount();
  });

  it('a failed action stays first in the footer past later results, until a key', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    // #1's triage takes a moment; #2's fails at once.
    const c = conns[0]!;
    const call = c.call.bind(c);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let triages = 0;
    c.call = (async (method: string, params?: unknown) => {
      const n = method === 'analyze.triage' ? ++triages : 0;
      if (n === 1) await held;
      if (n === 2) throw new RpcError(RpcErrorCode.Conflict, 'Triage refused\nfor this test.');
      return call(method, params);
    }) as typeof c.call;
    await ui.press('t'); // #1: held
    await ui.waitFor('⋯ Triaging octo/repo#1');
    await ui.press(KEY.up);
    await ui.waitFor('#2  ·  issue');
    await ui.press('t'); // #2: fails, with a message of two lines
    await ui.waitFor('octo/repo#2: Triage refused for this test.'); // on one line, naming its item
    // #1 finishes with no key pressed: its result shows, and the failure stays, first on the line.
    release();
    const s = await ui.waitFor('octo/repo#1: ');
    const footer = s.split('\n').find((l) => l.includes('octo/repo#1: '))!;
    expect(footer).toMatch(/^octo\/repo#2: Triage refused for this test\. \(esc to dismiss\)/);
    expect(footer).toContain('octo/repo#1: bug'); // the result names its item already: no prefix
    // Scrolling (the mouse wheel sends arrows) leaves it; any other key dismisses it and still
    // does its job (here: nothing, esc in the list).
    await ui.press(KEY.down, KEY.up, KEY.pageDown, 'j', 'k');
    await new Promise((r) => setTimeout(r, 300));
    expect(ui.screen()).toContain('Triage refused for this test.');
    await ui.press(KEY.esc);
    await ui.waitFor(/^(?![\s\S]*Triage refused)/);
    ui.app.unmount();
  });

  it('esc only dismisses a failure, even under a dialog; a star goes on while the item runs', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    const c = conns[0]!;
    const call = c.call.bind(c);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    c.call = (async (method: string, params?: unknown) => {
      if (method === 'analyze.triage') {
        await new Promise((r) => setTimeout(r, 300));
        throw new RpcError(RpcErrorCode.Conflict, 'Triage refused for this test.');
      }
      if (method === 'analyze.plan') await held;
      return call(method, params);
    }) as typeof c.call;
    await ui.press(KEY.up);
    await ui.waitFor('#2  ·  issue');
    await ui.press('t', KEY.down); // #2 fails in a moment; meanwhile #1 opens a dialog
    await ui.waitFor('#1  ·  issue');
    await ui.press('X');
    await ui.waitFor('Stop the Claude work on octo/repo#1?');
    await ui.waitFor('octo/repo#2: Triage refused for this test.');
    await ui.press(KEY.esc); // the failure goes; the dialog stays
    await ui.waitFor(/^(?![\s\S]*Triage refused)/);
    expect(ui.screen()).toContain('Stop the Claude work on octo/repo#1?');
    await ui.press(KEY.esc);
    await ui.waitFor(/^(?![\s\S]*Stop the Claude work)/);
    // A plan runs on #1 for a while: starring it is not refused meanwhile.
    await ui.press('p');
    await ui.waitFor('⋯ Planning octo/repo#1');
    await ui.press('s');
    await ui.waitFor('Starred octo/repo#1.');
    release();
    await ui.waitFor(/^(?![\s\S]*⋯ )/);
    ui.app.unmount();
  });

  it('a failure that comes while a prompt is open waits for it to close', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: unknown) => {
      if (method !== 'analyze.triage') return call(method, params);
      await new Promise((r) => setTimeout(r, 300));
      throw new RpcError(RpcErrorCode.Conflict, 'Triage refused for this test.');
    }) as typeof c.call;
    await ui.press('t', '/'); // the filter prompt (in the footer's place) is open when it fails
    await ui.waitFor('Filter:');
    await new Promise((r) => setTimeout(r, 700)); // it has failed by now (after 300 ms)
    await ui.press(...'crash', KEY.esc); // typed and closed before the failure was ever drawn
    await ui.waitFor('Triage refused for this test. (esc to dismiss)');
    await ui.press(KEY.esc);
    await ui.waitFor(/^(?![\s\S]*Triage refused)/);
    ui.app.unmount();
  });

  it('a blocked post while another dialog is open says how to recover, first, as is', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('a post reply');
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: unknown) => {
      if (method !== 'drafts.post') return call(method, params);
      await new Promise((r) => setTimeout(r, 400));
      throw new RpcError(RpcErrorCode.Conflict, 'An earlier attempt to post this draft did not finish.', {
        type: 'PostBlockedError',
      });
    }) as typeof c.call;
    await ui.press('a');
    await ui.waitFor('Post this comment publicly');
    await ui.press('y', '?'); // help is open when the answer comes
    const s = await ui.waitFor('It may already be on GitHub: check octo/repo#1 (g).');
    expect(s).toContain('Move around'); // in the footer, under the help that stays open
    expect(s).not.toContain('Unexpected error');
    ui.app.unmount();
  });

  it('while a profile rebuilds, the Memory view opens no note prompt, editor or dialog', async () => {
    await addRepo();
    const edit = vi.fn(async (t: string) => `${t} edited`);
    const ui = mount({ edit });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.left, 'm');
    await ui.waitFor('Memory · octo/repo');
    await ui.press('a', ...'Tests need NODE_ENV=test', KEY.enter);
    await ui.waitFor(/Repo notes \(1\)/);
    const c = conns[0]!;
    const call = c.call.bind(c);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    c.call = (async (method: string, params?: unknown) => {
      if (method === 'profile.rebuild') await held;
      return call(method, params);
    }) as typeof c.call;
    await ui.press('R');
    await ui.waitFor('Rebuild the repo profile of octo/repo with Claude?');
    await ui.press('y');
    await ui.waitFor('⋯ Rebuilding the profile of octo/repo');
    for (const key of ['a', 'e']) {
      await ui.press(key); // refused before anything is typed, so nothing is lost
      await ui.waitFor('Still working on octo/repo.');
      const s = ui.screen();
      expect(s).toContain('Memory · octo/repo');
      expect(s).not.toContain('New note');
      await ui.press(KEY.esc, 'm'); // a fresh screen, so the next refusal is seen anew
      await ui.waitFor(/^(?![\s\S]*Still working on octo\/repo\.)/);
    }
    expect(edit).not.toHaveBeenCalled();
    release();
    await ui.waitFor(/^(?![\s\S]*⋯ )/);
    ui.app.unmount();
  });

  it('X stops the run on the item, only after y, and the detail offers to run it again', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    let started!: () => void;
    const inClaude = new Promise<void>((r) => (started = r));
    // Like the real runner: runs until stopped, then fails as stopped.
    daemon.runner.mockImplementationOnce(
      (o) =>
        new Promise((_, rej) => {
          started();
          o.signal?.addEventListener('abort', () =>
            rej(new ClaudeRunError(STOPPED_MESSAGE, 'cancelled', 0.3, null)),
          );
        }),
    );
    await ui.press('p');
    await inClaude;
    await ui.press('X');
    let s = await ui.waitFor('Stop the Claude work on octo/repo#1?');
    expect(s).toContain('counts at what it was allowed to spend');
    await ui.press('n'); // cancelled: still running
    await new Promise((r) => setTimeout(r, 200));
    expect(ui.screen()).toContain('Planning octo/repo#1');
    await ui.press('X');
    await ui.waitFor('Stop the Claude work on octo/repo#1?');
    await ui.press('y');
    await ui.waitFor('Stopped by you before Claude finished');
    s = await ui.waitFor('Last run stopped');
    expect(s).toContain('p  run it again');
    ui.app.unmount();
  });

  it('X during an implement run that already committed: the change is kept, and the toast says what did not run', async () => {
    await addRepo();
    const c = await daemon.control.connect();
    conns.push(c);
    const [repo] = await c.call<{ id: number }[]>('repos.list');
    await c.call('repos.update', { id: repo!.id, patch: { settings: { checks: { test: 'true' } } } });
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    // Claude finishes the change just as the user stops it: the commit stays, the checks don't run.
    const real = daemon.runner.getMockImplementation()!;
    let started!: () => void;
    const inClaude = new Promise<void>((r) => (started = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      started();
      await new Promise((r) => o.signal?.addEventListener('abort', r));
      return real(o);
    });
    await ui.press('i');
    await ui.waitFor('y  implement');
    await ui.press('y');
    await inClaude;
    await ui.press('X');
    await ui.waitFor('Stop the Claude work on octo/repo#1?');
    await ui.press('y');
    const s = await ui.waitFor('Implemented on opencode/issue-1');
    expect(s).toContain('Stopped by you: the checks, fix rounds and self-review after it did not run.');
    ui.app.unmount();
  });

  it('after a failed run, the detail says so with the key that tries again, until a run works', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    // Refused before any run (the budget guard): retrying can't help, so no hint.
    daemon.runner.mockRejectedValueOnce(new BudgetExceededError(5, 5));
    await ui.press('t');
    await ui.waitFor('Daily Claude budget reached');
    expect(ui.screen()).not.toContain('Last run failed');
    await new Promise((r) => setTimeout(r, 200));
    expect(ui.screen()).not.toContain('Last run failed');
    // A run that started and failed: the hint names the key that tries again.
    daemon.runner.mockRejectedValueOnce(new ClaudeRunError('Claude timed out', 'timeout', 0.01, 'sess-1'));
    await ui.press('t');
    const s = await ui.waitFor('Last run failed');
    expect(s).toContain('t  try again (+ to add instructions first)');
    await ui.press('t');
    await ui.waitFor('octo/repo#1: ');
    await ui.waitFor(/^(?![\s\S]*Last run failed)/);
    ui.app.unmount();
  });

  it('cleans staged instructions as the daemon does: invisible characters alone are nothing', async () => {
    await addRepo();
    let text = '\u200B\u2066\r\n';
    const ui = mount({ edit: async () => text });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('+');
    await ui.waitFor('No changes.');
    expect(ui.screen()).not.toContain('Your instructions for the next run');
    text = 'Line one\r\n\u200BLine two';
    await ui.press('+');
    await ui.waitFor('Your instructions for the next run');
    expect(ui.screen()).toContain('Line one');
    expect(ui.screen()).toContain('Line two');
    expect(ui.screen()).not.toContain('u{200b}'); // stripped, not shown as an escape
    ui.app.unmount();
  });

  it('says when a cached reproduction asked for again was replaced by a newer one', async () => {
    await addRepo();
    const ui = mount({ rows: 60, edit: async () => 'Try it on Windows paths' });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('b  reproduce the bug first');
    await ui.press('+', 'b');
    await ui.waitFor('  Try it on Windows paths');
    await ui.press('y');
    await ui.waitFor(/Reproduced \(\$0\.05\)\. See/);
    await ui.waitFor('reproduced: the command fails with the reported'); // the detail has it
    await ui.press('b');
    await ui.waitFor('F  run Claude again');
    await ui.press('F'); // a newer, plain reproduction
    // Its own result: the first one's toast can still show beside the busy line meanwhile.
    await ui.waitFor(/^(?![\s\S]*⋯ )[\s\S]*Reproduced \(\$0\.05\)\. See/);
    // The same instructions again: the cache answers, and says a newer one is current.
    await ui.press('+', 'b');
    const dialog = await ui.waitFor('  Try it on Windows paths');
    // Not promised free: only the same instructions asked before are.
    expect(dialog).not.toContain('y shows that result for free');
    expect(dialog).toContain('Your instructions are part of what is cached');
    await ui.press('y');
    await ui.waitFor('That was an earlier reproduction: a newer one is current.');
    // Not used up: the current reproduction still hasn't had them.
    expect(ui.screen()).toContain('Your instructions stay staged');
    await ui.waitFor('Your instructions for the next run');
    ui.app.unmount();
  });

  it('keeps the cursor on an item that moves to the top, whichever list reloads first', async () => {
    await addRepo();
    daemon.notifications(); // item.changed after the plan reloads the lists once more
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    // Any read of the top list answers late: read apart from the Backlog, the item would be in
    // neither for a moment (items.lists reads both at once).
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: Record<string, unknown>) => {
      if (method.startsWith('items.list') && JSON.stringify(params).includes('"triaged"'))
        await new Promise((r) => setTimeout(r, 300));
      return call(method, params);
    }) as typeof c.call;
    await ui.press('p');
    await ui.waitFor('Plan ready');
    await new Promise((r) => setTimeout(r, 600)); // both lists have reloaded
    expect(ui.screen()).toContain('[bug] [good first issue]'); // still the item's detail
    await ui.press('p'); // acts on the item, not on a group header
    await ui.waitFor('Plan ready');
    expect(ui.screen()).not.toContain('Select an issue or pull request first');
    ui.app.unmount();
  });

  it('the detail never blanks while its item moves to the top list', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    // Every frame from the plan until both lists have reloaded shows #1's detail: for one render
    // the cursor's row held another row, and the detail emptied and loaded again.
    const frames: string[] = [];
    const timer = setInterval(() => frames.push(ui.screen()), 5);
    await ui.press('p');
    await ui.waitFor('Plan ready');
    await new Promise((r) => setTimeout(r, 600));
    clearInterval(timer);
    expect(ui.screen()).toContain('▾ Backlog (1)'); // it did move: to the top list
    const blank = frames.filter((f) => !f.includes('[bug] [good first issue]'));
    expect(blank.map((f) => (/Loading…|Select an item/.exec(f) ?? ['other'])[0])).toEqual([]);
    ui.app.unmount();
  });

  it('a repo added above the cursor moves neither the repo nor the item it is on, even for a frame', async () => {
    await addRepo();
    daemon.notifications(); // the new repo reaches the dashboard as from a real daemon
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    const frames: string[] = [];
    const timer = setInterval(() => frames.push(ui.screen()), 5);
    const other = await daemon.control.connect();
    conns.push(other);
    await other.call('repos.add', { owner: 'alpha', name: 'x' }); // sorts above octo/repo
    await ui.waitFor('alpha/x');
    await new Promise((r) => setTimeout(r, 600));
    clearInterval(timer);
    // Every frame: the items pane on octo/repo, and #1's detail. For one render the old index held
    // the row above (alpha/x), whose lists began to load, and the item cursor went to the top.
    const off = frames.filter(
      (f) => !/octo\/repo {2}· {2}polled/.test(f) || !f.includes('[bug] [good first issue]'),
    );
    expect(off.length).toBe(0);
    ui.app.unmount();
  });

  it('an alert for background analysis says when the plan the user shaped was kept', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    daemon.server.notify('item.analyzed', {
      itemId: 1,
      repoId: 1,
      ref: 'octo/repo#1',
      title: 'Crash',
      action: 'triaged',
      summary: 'Crash on start',
      planHeld: 'your refined plan is kept\u001b[2J; re-plan or refine to update it',
    });
    const s = await ui.waitFor('your refined plan is kept');
    expect(s).toContain('Analysed octo/repo#1: Crash on start (your refined plan is kept\\u{1b}[2J; re-plan');
    ui.app.unmount();
  });

  it('the detail says when the item changed on GitHub after its plan', async () => {
    await addRepo();
    daemon.notifications(); // item.changed refreshes the detail, as with a real daemon
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    expect(ui.screen()).not.toContain('after this plan');
    // A poll stores a new title (what the plan read); the daemon says so with the next change.
    const one = daemon.h.db
      .select()
      .from(items)
      .all()
      .find((i) => i.number === 1 && i.kind === 'issue')!;
    daemon.h.db
      .update(items)
      .set({ title: 'Crash on start and on resume' })
      .where(eq(items.id, one.id))
      .run();
    daemon.server.notify('item.changed', { itemId: one.id, repoId: one.repoId });
    await ui.waitFor('The item changed on GitHub after this plan: p re-plans');
    ui.app.unmount();
  });

  it('a list read that answers late never undoes a newer one', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    const c = conns[0]!;
    const call = c.call.bind(c);
    let slow = true;
    c.call = (async (method: string, params?: Record<string, unknown>) => {
      if (method === 'items.lists' && slow) {
        slow = false; // only the read for opening the Backlog
        const r = await call(method, params); // read now, answered after the newer read
        await new Promise((res) => setTimeout(res, 400));
        return r;
      }
      return call(method, params);
    }) as typeof c.call;
    await ui.press(KEY.down, KEY.enter); // opens the Backlog: a read that answers late
    // Meanwhile #1 moves to the top list, and closing the Backlog reads the lists again.
    const other = await daemon.control.connect();
    conns.push(other);
    const item = await other.call<{ id: number }>('items.find', { repoId: 1, number: 1 });
    await other.call('items.update', { id: item.id, patch: { status: 'triaged' } });
    await ui.press(KEY.enter);
    await ui.waitFor('Crash on start');
    await new Promise((r) => setTimeout(r, 700)); // the late answer has come in
    expect(ui.screen()).toContain('Crash on start'); // still in the top list
    ui.app.unmount();
  });

  it('plans, then posts the draft only after showing it and getting y', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    // The footer offers what works for this item now: before a plan, planning; not posting.
    let s = await ui.waitFor('enter open   p plan   t triage');
    expect(s).toContain('? keys   q quit');
    expect(s).not.toContain('a post reply');

    await ui.press('p');
    await ui.waitFor('Plan ready');
    await ui.waitFor('Comment #');
    expect(ui.screen()).toContain('I can take this.');
    await ui.waitFor('a post reply');

    posted.length = 0;
    await ui.press('a');
    s = await ui.waitFor('Post this comment publicly to octo/repo#1 on GitHub?');
    expect(s).toContain('I can take this.');
    expect(s).toContain('y  post it');
    await ui.press('n');
    await ui.waitFor('tab issues/PRs'); // back in the list (the footer only shows there)
    expect(posted).toHaveLength(0); // cancelled: nothing posted

    await ui.press('a');
    await ui.waitFor('Post this comment publicly');
    await ui.press('y');
    await ui.waitFor('Posted to octo/repo#1');
    expect(posted).toEqual([expect.objectContaining({ body: 'I can take this.', issue_number: 1 })]);
    ui.app.unmount();
  });

  it('e saves a proposed issue that still holds a lone carriage return, even unchanged', async () => {
    outputs.plan.proposedIssues = [
      { title: 'Broken link in README', body: 'It 404s.', evidence: 'README.md' },
    ];
    await addRepo();
    const ui = mount({ edit: async (t: string) => t }); // saved unchanged (vim keeps the ^M)
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    await ui.press('p');
    await ui.waitFor('Proposed issue #');
    // Stored before drafts were normalized: posting refuses it until an edit is saved.
    const { drafts } = schema;
    daemon.h.db.update(drafts).set({ body: 'token abc\rThanks!' }).where(eq(drafts.type, 'issue')).run();
    await ui.press('I');
    await ui.waitFor('File this as a new issue in octo/repo on GitHub?');
    await ui.press('e');
    await ui.waitFor(/Saved proposed issue #\d+/);
    expect(daemon.h.db.select().from(drafts).where(eq(drafts.type, 'issue')).get()!.body).toBe(
      'token abc\nThanks!',
    );
    ui.app.unmount();
  });

  it('a proposed issue saved after its dialog was closed never covers a dialog opened meanwhile', async () => {
    outputs.plan.proposedIssues = [
      { title: 'Broken link in README', body: 'It 404s.', evidence: 'README.md' },
    ];
    await addRepo();
    const ui = mount({ edit: async () => 'Broken link in the README\n\nIt 404s on the home page.\n' });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    await ui.press('p');
    await ui.waitFor('Proposed issue #');
    const c = conns[0]!;
    const call = c.call.bind(c);
    c.call = (async (method: string, params?: unknown) => {
      if (method === 'drafts.update') await new Promise((r) => setTimeout(r, 400));
      return call(method, params);
    }) as typeof c.call;
    await ui.press('I');
    await ui.waitFor('File this as a new issue in octo/repo on GitHub?');
    await ui.press('e'); // the dialog closes for the editor; saving takes a moment
    await new Promise((r) => setTimeout(r, 100)); // the editor has given the terminal back
    await ui.press('X'); // meanwhile the user opens another dialog
    await ui.waitFor('Stop the Claude work on octo/repo#1?');
    await new Promise((r) => setTimeout(r, 700)); // saved now
    expect(ui.screen()).toContain('Stop the Claude work on octo/repo#1?');
    expect(ui.screen()).not.toContain('File this as a new issue');
    await ui.press('n');
    await ui.waitFor(/Press I on octo\/repo#1 to see it again/);
    ui.app.unmount();
  });

  it('files a proposed issue with I only after showing it and getting y; e edits it, x discards it', async () => {
    outputs.plan.proposedIssues = [
      { title: 'Broken link in README', body: 'It 404s.', evidence: 'README.md' },
      { title: 'Missing test for parse()', body: 'Nothing covers it.', evidence: 'src/parse.ts' },
    ];
    await addRepo();
    const ui = mount({
      edit: async () => '# Crash on start\n\nThe app crashes on start, and the link 404s.\n',
    });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug] [good first issue]');
    await ui.press('p');
    await ui.waitFor('Plan ready');
    await ui.waitFor('Proposed issue #');

    // The oldest proposal first, with exactly what would be filed; n files nothing.
    posted.length = 0;
    await ui.press('I');
    let s = await ui.waitFor('File this as a new issue in octo/repo on GitHub?');
    expect(s).toContain('Proposed issue 1 of 2');
    expect(s).toContain('Title: Broken link in README');
    expect(s).toContain('No open issue openCODE has fetched from octo/repo has a similar title');
    expect(s).toContain('y  file it      e  edit      x  discard      n  cancel');
    await ui.press('n');
    await ui.waitFor('tab issues/PRs');
    expect(posted).toHaveLength(0);

    // e edits title and body together and comes back to the dialog with the saved text.
    await ui.press('I');
    // Wait for the dialog itself: the titles are in the detail pane's preview too.
    await ui.waitFor('File this as a new issue in octo/repo on GitHub?');
    await ui.press('e');
    s = await ui.waitFor('Title: Crash on start');
    expect(s).toContain('The app crashes on start, and the link 404s.');
    // The new title is like open issue #1, so the dialog now lists it.
    expect(s).toMatch(/Possible duplicates[^\n]*\n[^\n]*#1 Crash on start/);
    await ui.press('y');
    await ui.waitFor('Filed in octo/repo: https://github.com/octo/repo/issues/42');
    expect(posted).toEqual([
      expect.objectContaining({
        title: 'Crash on start',
        body: 'The app crashes on start, and the link 404s.',
      }),
    ]);

    // The other one: x asks to discard it; nothing is filed.
    await ui.press('I');
    s = await ui.waitFor('Proposed issue 1 of 1');
    expect(s).toContain('Title: Missing test for parse()');
    // Safety: a "y" typed with the "x" never answers the discard dialog that "x" opens.
    ui.burst('x', 'y');
    await ui.waitFor(/Discard draft #\d+ for octo\/repo#1\?/);
    await new Promise((r) => setTimeout(r, 300));
    expect(ui.screen()).toMatch(/Discard draft #\d+ for octo\/repo#1\?/); // still asking
    await ui.press('y');
    await ui.waitFor(/Discarded draft #\d+/);
    expect(posted).toHaveLength(1);
    await ui.press('I');
    await ui.waitFor(/No proposed issues (left )?for this item\./);
    ui.app.unmount();
  });

  it('jobs.cancel as implement finishes: the change is kept, nothing after the stop runs', async () => {
    await addRepo();
    const c = await daemon.control.connect();
    conns.push(c);
    const [repo] = await c.call<{ id: number }[]>('repos.list');
    await c.call('repos.update', {
      id: repo!.id,
      patch: { settings: { checks: { test: 'echo ran > checks-ran.txt' } } },
    });
    const item = await c.call<{ id: number }>('items.find', { repoId: repo!.id, number: 1 });
    await c.call('analyze.plan', { itemId: item.id });
    const { commands } = await c.call<{ commands: { kind: string; command: string }[] }>('implement.checks', {
      itemId: item.id,
      purpose: 'implement',
    });
    // Claude finishes the change just as the user stops the job (the stop arrives mid-run).
    const real = daemon.runner.getMockImplementation()!;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    daemon.runner.mockImplementationOnce(async (o) => {
      started();
      await new Promise((r) => o.signal?.addEventListener('abort', r));
      return real(o);
    });
    const calls = daemon.runner.mock.calls.length;
    const run = c.call<{
      output: {
        commitSha: string | null;
        checks: unknown[];
        reviewNote: string | null;
        worktree: string;
        fixRounds?: unknown[];
        fixStopped?: string | null;
      };
    }>('implement.run', { itemId: item.id, checksHash: checksHash(commands) });
    await running;
    expect(await c.call('jobs.cancel', { itemId: item.id })).toEqual({ stopped: 1 });
    // Claude had finished: its commit is kept, but nothing after the stop ran, and the record says why.
    const r = await run;
    expect(r.output.commitSha).toBeTruthy();
    expect(r.output.checks).toEqual([
      expect.objectContaining({ exitCode: null, outputTail: expect.stringMatching(/Stopped by you/) }),
    ]);
    expect(r.output.reviewNote).toMatch(/Self-review skipped: Stopped by you/);
    expect(r.output.fixRounds ?? []).toEqual([]); // no fix round was tried
    expect(r.output.fixStopped ?? null).toBeNull();
    expect(daemon.runner.mock.calls.length).toBe(calls + 1); // no fix round or self-review ran
    expect(existsSync(join(r.output.worktree, 'checks-ran.txt'))).toBe(false);
  });

  it('names the checks before implementing, shows their real results, and reruns them with T', async () => {
    await addRepo();
    const c = await daemon.control.connect();
    const [repo] = await c.call<{ id: number }[]>('repos.list');
    await c.call('repos.update', {
      id: repo!.id,
      patch: {
        settings: {
          checks: { setup: 'true', test: 'test -f README.md', lint: 'echo 2 style problems; exit 2' },
        },
      },
    });
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');

    await ui.press('i');
    const dialog = await ui.waitFor('Afterwards openCODE runs these checks itself:');
    expect(dialog).toContain('lint: echo 2 style problems; exit 2');
    expect(dialog).toContain('test: test -f README.md');
    // Setup runs first, and the dialog says what the run can reach.
    expect(dialog).toContain('First openCODE installs the dependencies');
    expect(dialog).toContain('setup: true');
    expect(dialog).toContain('Sandboxed: writes only inside the worktree');
    await ui.press('y');
    await ui.waitFor('Implemented on opencode/issue-1');
    await ui.waitFor('checks failed');
    // The per-check lines sit below the plan: focus the detail pane and scroll down to them.
    await ui.press(KEY.right, KEY.pageDown, KEY.pageDown);
    await ui.waitFor('lint failed: echo 2 style');
    expect(ui.screen()).toContain('test passed: test -f');
    expect(ui.screen()).toContain('2 style problems'); // the end of the failing output
    // Rerunning them while lint still fails says so plainly: an expected outcome, not a crash.
    await ui.press('T');
    await ui.waitFor('Run these checks on the implementation of octo/repo#1?');
    await ui.press('y');
    await ui.waitFor('Checks failed: lint. See the detail pane.');
    expect(ui.screen()).not.toContain('Unexpected error');
    await ui.press(KEY.esc);
    await ui.waitFor(/^(?![\s\S]*Checks failed: lint)/);

    // Fix the lint command, then rerun the checks: no Claude call, just the commands.
    await c.call('repos.update', { id: repo!.id, patch: { settings: { checks: { lint: '' } } } });
    c.close();
    await ui.press('T');
    const ask = await ui.waitFor('Run these checks on the implementation of octo/repo#1?');
    expect(ask).toContain('test: test -f README.md');
    expect(ask).not.toContain('lint: echo');
    // The install that runs first is named as such, and so is the sandbox.
    expect(ask).toContain('First openCODE installs the dependencies');
    expect(ask).toMatch(/sandbox/i);
    await ui.press('y');
    await ui.waitFor('All checks passed (setup, test).');
    // The check results changed, so the review is fresh (they are part of what it saw)…
    await ui.press('w');
    await ui.waitFor('Self-review: ready ($0.05). See the detail pane.');
    // …and asking again about the same change and results is free.
    await ui.press('w');
    await ui.waitFor('Self-review: ready (cached, no cost). See the detail pane.');
    // The detail refreshes when the daemon reports the change: the lint result goes away.
    await ui.waitFor(/^(?![\s\S]*lint failed)[\s\S]*test passed: test -f/);
    // With no check left but the install, T says how to set one, not that something crashed.
    const c2 = await daemon.control.connect();
    conns.push(c2);
    await c2.call('repos.update', { id: repo!.id, patch: { settings: { checks: { test: '' } } } });
    await ui.press('T');
    await ui.waitFor('No test, lint or reproduction check is known');
    expect(ui.screen()).not.toContain('Unexpected error');
    ui.app.unmount();
  });

  it("reviews Claude's suggested notes and manages memory with m, deleting only after y", async () => {
    await addRepo();
    outputs.plan.suggestedNotes = [
      { scope: 'repo', body: 'Tests need NODE_ENV=test', why: 'package.json' },
      { scope: 'item', body: 'Only the v2\x1b[2K parser', why: 'read it' },
      { scope: 'repo', body: 'Docs build with mkdocs', why: 'read it' },
    ];
    const edit = vi.fn(async (t: string) => t.replace('NODE_ENV=test', 'NODE_ENV=test in CI'));
    const ui = mount({ edit });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('3 suggested notes (m)');
    await ui.waitFor('3 notes to review'); // in the repository details panel // the repo badge, not the detail pane's line

    await ui.press('m');
    let s = await ui.waitFor('Memory · octo/repo');
    expect(s).toContain('Suggested by Claude (3)');
    expect(s).toContain('from the plan of #1');
    expect(s).toContain('Only the v2\\u{1b}[2K parser'); // escapes made visible
    // e on a suggestion: edit it in $EDITOR, then accept that version.
    await ui.press('e');
    await ui.waitFor('Accepted your version of note');
    expect(edit).toHaveBeenCalledWith('Tests need NODE_ENV=test\n', expect.stringMatching(/^note-\d+\.md$/));
    s = await ui.waitFor('Suggested by Claude (2)');
    expect(s).toMatch(/Repo notes \(1\)[\s\S]*NODE_ENV=test in CI/);
    await ui.press('x'); // dismiss the item suggestion (now first)
    await ui.waitFor('Suggested by Claude (1)');
    await ui.waitFor('1 dismissed');
    await ui.press('y'); // accept the last one as shown
    await ui.waitFor('None waiting.');
    await ui.waitFor('Repo notes (2)');

    await ui.press('A', ...'Reporter is on Windows', KEY.enter);
    await ui.waitFor(/Notes for #1 \(1\)[\s\S]*Reporter is on Windows/);
    // d asks first and shows the note; n keeps it.
    await ui.press('d');
    await ui.waitFor('Delete note #');
    expect(ui.screen()).toContain('Reporter is on Windows');
    await ui.press('n');
    await ui.waitFor('Memory · octo/repo');
    await ui.press('d');
    await ui.waitFor('Delete note #');
    await ui.press('y');
    await ui.waitFor(/Deleted note #\d+/);
    s = await ui.waitFor('Memory · octo/repo');
    expect(s).not.toContain('Reporter is on Windows');
    // R names the cost cap before anything runs.
    await ui.press('R');
    await ui.waitFor('Rebuild the repo profile of octo/repo with Claude?');
    expect(ui.screen()).toMatch(/costs at most \$\d/);
    await ui.press('n');
    await ui.press(KEY.esc);
    await ui.waitFor('tab issues/PRs');
    ui.app.unmount();
  });

  it('a note prompt opened while the Memory view reloads keeps what is typed', async () => {
    await addRepo();
    outputs.plan.suggestedNotes = [
      { scope: 'repo', body: 'First suggestion', why: 'x' },
      { scope: 'repo', body: 'Second suggestion', why: 'x' },
    ];
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('2 notes to review');
    await ui.press('m');
    await ui.waitFor('Suggested by Claude (2)');
    // Press a the moment the shorter list is written, before React runs the effect that pulls the
    // cursor back into range: that effect must not close the prompt a opens.
    const write = ui.stdout.write;
    let pressed = false;
    ui.stdout.write = (t: string, done?: () => void) => {
      const r = write(t, done);
      if (!pressed && stripAnsi(t).includes('Suggested by Claude (1)')) {
        pressed = true;
        ui.burst('a');
      }
      return r;
    };
    await ui.press(KEY.down, 'x');
    await ui.waitFor('New note:');
    ui.stdout.write = write;
    await ui.press(...'Maintainers', KEY.enter);
    await ui.waitFor(/Repo notes \(1\)[\s\S]* {2}Maintainers/);
    ui.app.unmount();
  });

  it('Memory view: a, E, ? and back, R then y rebuilds, and the selection follows a shrinking list', async () => {
    await addRepo();
    outputs.plan.suggestedNotes = [
      { scope: 'repo', body: 'First suggestion', why: 'x' },
      { scope: 'repo', body: 'Second suggestion', why: 'x' },
    ];
    const edit = vi.fn(async (t: string) => `${t}\nMY PROFILE EDIT`);
    const ui = mount({ edit });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('2 notes to review');
    await ui.press('m');
    await ui.waitFor('Suggested by Claude (2)');
    // Regression: dismissing the last entry moves the highlight to what y would act on.
    await ui.press(KEY.down, 'x');
    await ui.waitFor('Suggested by Claude (1)');
    expect(ui.screen()).toMatch(/› repo\s+First suggestion/);

    await ui.press('a', ...'Maintainers like small PRs', KEY.enter);
    await ui.waitFor(/Repo notes \(1\)[\s\S]*Maintainers like small PRs/);

    // Regression: a confirmed rebuild runs Claude even when the profile looks current.
    const profileRuns = () =>
      daemon.runner.mock.calls.filter(([o]) => o.schema === ProfileOutputSchema).length;
    const before = profileRuns();
    await ui.press('R');
    await ui.waitFor('It runs even if the profile looks up to date.');
    expect(ui.screen()).not.toContain('your version is replaced');
    await ui.press('y');
    await ui.waitFor(/Profile \w+/);
    expect(profileRuns()).toBe(before + 1);
    await ui.waitFor(/rev 2 at/);

    await ui.press('E');
    await ui.waitFor('Saved your profile');
    expect(edit).toHaveBeenCalledWith(expect.stringContaining('# '), 'octo-repo-profile.md');
    await ui.waitFor('edited by you');
    await ui.press('R');
    await ui.waitFor('You edited the current profile: your version is replaced.');
    await ui.press('n');

    // Regression: help opened here returns here.
    await ui.press('?');
    await ui.waitFor('Keys');
    await ui.press(KEY.esc);
    await ui.waitFor('Memory · octo/repo');
    ui.app.unmount();
  });

  it('U marks unseen and keeps it so; Y reverts an edit and Z undoes a refinement, each after y', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Plan ready');
    const item = daemon.h.db
      .select()
      .from(items)
      .all()
      .find((i) => i.number === 1 && i.kind === 'issue')!;
    await ui.waitFor(/◐ +#1 +Crash on start/); // the list has reloaded: planned, with it selected
    await ui.waitFor('Spent $0.05 on this item');
    // Regression: the item stays unseen while it is still selected (no automatic mark-seen).
    await ui.press('U');
    await ui.waitFor('Marked octo/repo#1 unseen');
    await new Promise((r) => setTimeout(r, 200));
    expect(
      daemon.h.db
        .select()
        .from(items)
        .all()
        .find((i) => i.id === item.id)!.seen,
    ).toBe(false);
    await ui.press('U');
    await ui.waitFor('Marked octo/repo#1 seen');

    const c = await daemon.control.connect();
    const [plan] = (await c.call('analyses.list', { itemId: item.id })) as { id: number }[];
    await c.call('analyses.update', { id: plan!.id, outputMd: '# MY EDITED PLAN' });
    c.close();
    await ui.waitFor('MY EDITED PLAN');
    await ui.press('Y');
    await ui.waitFor("Replace the current plan of octo/repo#1 with Claude's version?");
    expect(ui.screen()).toContain('Guard the null config'); // the text that comes back
    await ui.press('y');
    await ui.waitFor("Reverted: the plan is now Claude's original. There is nothing further to revert.");
    await ui.waitFor(
      /Plan {2}· {2}effort S {2}· {2}sonnet {2}· {2}\$0\.05 {2}· {2}\d+s ago\s+│[\s\S]*Guard the null config/,
    ); // refreshed
    expect(ui.screen()).not.toContain('MY EDITED PLAN');

    await ui.press('r');
    // The label is a question: no colon after its question mark.
    const ask = await ui.waitFor('How should the plan change?');
    expect(ask).not.toContain('change?:');
    await ui.press(...'smaller', KEY.enter);
    await ui.waitFor('Plan refined');
    await ui.waitFor('Spent $0.10 on this item'); // the detail shows the refinement
    await ui.press('Z');
    await ui.waitFor('Undo the latest refinement of octo/repo#1?');
    await ui.press('n');
    await ui.waitFor('tab issues/PRs');
    await ui.press('Z');
    await ui.waitFor('Undo the latest refinement');
    await ui.press('y');
    await ui.waitFor(/Undone: plan #\d+ is the current plan again/);
    await new Promise((r) => setTimeout(r, 500)); // the detail reloads (plan and refinement look alike)
    await ui.press('Z');
    await ui.waitFor('The latest plan is not a refinement');
    ui.app.unmount();
  });

  it('saves edits from $EDITOR and filters the list', async () => {
    await addRepo();
    const edit = vi.fn(async (t: string) => `${t}\nEdited.`);
    const ui = mount({ edit });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    await ui.press('e');
    await ui.waitFor('Saved draft');
    expect(edit).toHaveBeenCalledWith('I can take this.', expect.stringMatching(/^draft-\d+\.md$/));
    // The draft sits below the plan: focus the detail pane and scroll down to it.
    await ui.press(KEY.right, KEY.pageDown, KEY.pageDown);
    await ui.waitFor('Edited.');
    await ui.press(KEY.esc);

    await ui.press('/', ...'label:bug', KEY.enter);
    // While searching, the old rows are not shown; then only the matches are.
    const s = await ui.waitFor(/filter: label:bug[\s\S]*Crash on/);
    expect(s).not.toContain('Searching…');
    expect(s).not.toContain('Docs typo');
    expect(s).not.toContain('Backlog');
    // The filter has a line of its own under the tabs, and the list starts right under it.
    expect(s).toMatch(
      /│ Issues 2 {3}Pull requests 1 +│[^\n]*\n[^\n]*│ filter: label:bug +│[^\n]*\n[^\n]*#1 {2}Crash on/,
    );
    await ui.press(KEY.esc);
    await ui.waitFor('▾ Backlog (1)'); // #1 left the backlog when it was planned
    ui.app.unmount();
  });

  it('groups repositories by owner; enter folds an owner, and repo keys need a repository', async () => {
    const c = await daemon.control.connect();
    for (const [owner, name] of [
      ['octo', 'repo'],
      ['octo', 'api'],
      ['zed', 'tool'],
    ])
      await c.call('repos.add', { owner, name });
    c.close();
    await daemon.settle();
    const ui = mount();
    await ui.waitFor(/Repositories[\s\S]*▾ octo \(2\)[\s\S]* {4}api[\s\S]* {4}repo[\s\S]*zed\/tool/);
    await ui.press(KEY.left);
    await ui.press(KEY.up, KEY.up, KEY.up); // to the owner's row at the top
    await ui.press(KEY.enter);
    const s = await ui.waitFor('▸ octo (2)');
    expect(s).not.toMatch(/ {4}api/);
    // On an owner's row, pausing needs a repository.
    await ui.press(' ');
    await ui.waitFor('Select a repository');
    const after = await daemon.control.connect();
    const repos = await after.call<{ settings: { paused?: boolean } }[]>('repos.list');
    after.close();
    expect(repos.every((r) => !r.settings.paused)).toBe(true);
    // Nor does the memory view open for a repo the cursor isn't on.
    await ui.press('m');
    await new Promise((r) => setTimeout(r, 200));
    expect(ui.screen()).not.toContain('Memory ·');
    // A refresh (here: another repo changes) keeps the cursor on the owner's row.
    const other = await daemon.control.connect();
    const zed = (await other.call<{ id: number; owner: string }[]>('repos.list')).find(
      (r) => r.owner === 'zed',
    )!;
    await other.call('repos.update', { id: zed.id, patch: { settings: { lazy: true } } });
    other.close();
    await new Promise((r) => setTimeout(r, 300));
    // From another owner's repo onto the folded owner: its own first repo is shown, not the last one.
    await ui.press(KEY.down);
    await ui.waitFor(/zed\/tool {2}· {2}polled/);
    await ui.press(KEY.up);
    await ui.waitFor(/octo\/api {2}· {2}polled/);
    // Unfolding keeps the cursor on the owner: enter again folds it.
    await ui.press(KEY.enter);
    await ui.waitFor('▾ octo (2)');
    await ui.press(KEY.enter);
    await ui.waitFor('▸ octo (2)');
    ui.app.unmount();
  });

  it('wraps a long title onto a second line in the list, and moves by whole rows', async () => {
    await addRepo();
    const one = daemon.h.db
      .select()
      .from(items)
      .all()
      .find((i) => i.number === 1 && i.kind === 'issue')!;
    daemon.h.db
      .update(items)
      .set({
        title: 'Crash on start when the config file is empty',
        status: 'new',
      })
      .where(eq(items.id, one.id))
      .run();
    const ui = mount();
    // The end of the title is on the line under it, not cut with "…".
    await ui.waitFor(/#1 {2}Crash on start when the {2,}\S+ │[^\n]*\n[^\n]*│ {10}config file is empty {2,}│/);
    // The next row down is the Backlog group, right under the two lines of the title.
    await ui.press(KEY.down, KEY.enter);
    await ui.waitFor(/file is empty {2,}│[^\n]*\n[^\n]*▾ Backlog/);
    ui.app.unmount();
  });

  it("shows the selected repository's details under the list", async () => {
    await addRepo();
    const ui = mount();
    const s = await ui.waitFor(/1\.2k stars[\s\S]*56 forks/);
    expect(s).toContain('7 contributors');
    expect(s).toContain('A test repository');
    expect(s).toContain('TypeScript  ·  MIT');
    expect(s).toContain('2 issues  ·  1 PR open');
    // The panel starts right under the list, with no blank row between them.
    expect(s).toMatch(/╰─+╯│[^\n]*\n╭─+╮│/);
    ui.app.unmount();
  });

  it('resizes the repos pane with [ and ], and by dragging its edge with the mouse', async () => {
    await addRepo();
    let send: MouseListener = () => {};
    const ui = mount({
      mouse: (l) => {
        send = l;
        return () => {};
      },
    });
    /** The repos pane's width: where its top border ends. */
    const reposWidth = (s: string) =>
      s
        .split('\n')
        .find((l) => l.startsWith('╭'))!
        .indexOf('╮') + 1;
    const waitWidth = async (w: number) => {
      for (let n = 0; reposWidth(ui.screen()) !== w; n++) {
        if (n > 200) throw new Error(`The repos pane stayed ${reposWidth(ui.screen())} wide, not ${w}`);
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    await ui.waitFor('▸ Backlog (2)');
    await waitWidth(30);
    await ui.press(']');
    await waitWidth(32);
    await ui.press('[', '[');
    await waitWidth(28);
    const mouse = (e: MouseEvent) => send(e);
    // A drag that starts away from the edge does nothing.
    mouse({ type: 'press', button: 0, x: 10, y: 5 });
    mouse({ type: 'drag', button: 0, x: 50, y: 5 });
    mouse({ type: 'release', button: 0, x: 50, y: 5 });
    await new Promise((r) => setTimeout(r, 50));
    expect(reposWidth(ui.screen())).toBe(28);
    // From the edge, the edge follows the pointer.
    mouse({ type: 'press', button: 0, x: 28, y: 5 });
    mouse({ type: 'drag', button: 0, x: 45, y: 6 });
    await waitWidth(45);
    mouse({ type: 'release', button: 0, x: 45, y: 6 });
    mouse({ type: 'drag', button: 0, x: 60, y: 6 }); // after the release it no longer follows
    await new Promise((r) => setTimeout(r, 50));
    expect(reposWidth(ui.screen())).toBe(45);
    ui.app.unmount();
  });

  it('remembers the repos pane width for the next session', async () => {
    await addRepo();
    let send: MouseListener = () => {};
    const ui = mount({
      mouse: (l) => {
        send = l;
        return () => {};
      },
    });
    const savedWidth = async () => {
      const c = await daemon.control.connect();
      try {
        return (await c.call<{ dashboard: { reposWidth: number | 'auto' } }>('config.get')).dashboard
          .reposWidth;
      } finally {
        c.close();
      }
    };
    const until = async (want: number | 'auto') => {
      for (let n = 0; (await savedWidth()) !== want; n++) {
        if (n > 200) throw new Error(`The saved width stayed ${String(await savedWidth())}, not ${want}`);
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    await ui.waitFor('▸ Backlog (2)');
    expect(await savedWidth()).toBe('auto');
    await ui.press(']', ']');
    await until(34); // once the keys stop
    // A drag saves once, on release; the width on screen, within bounds.
    send({ type: 'press', button: 0, x: 34, y: 5 });
    send({ type: 'drag', button: 0, x: 10, y: 5 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await savedWidth()).toBe(34);
    send({ type: 'release', button: 0, x: 10, y: 5 });
    await until(20);
    ui.app.unmount();
    // The next session opens at the saved width.
    const next = mount();
    await next.waitFor('▸ Backlog (2)');
    await next.waitFor(/^╭─{18}╮╭/m);
    // Quitting right after a resize still saves it.
    next.burst(']', 'q');
    await next.app.waitUntilExit();
    await until(22);
  });

  it('saves the repos pane width only when the user changed it', async () => {
    await addRepo();
    let send: MouseListener = () => {};
    const ui = mount({
      mouse: (l) => {
        send = l;
        return () => {};
      },
    });
    const savedWidth = async () => {
      const c = await daemon.control.connect();
      try {
        return (await c.call<{ dashboard: { reposWidth: number | 'auto' } }>('config.get')).dashboard
          .reposWidth;
      } finally {
        c.close();
      }
    };
    await ui.waitFor('▸ Backlog (2)');
    await ui.waitFor(/^╭─{28}╮╭/m);
    // A click on the border that doesn't move it keeps the automatic width.
    send({ type: 'press', button: 0, x: 30, y: 5 });
    send({ type: 'release', button: 0, x: 30, y: 5 });
    // A drag cut short by a dialog goes back to where it started, unsaved.
    send({ type: 'press', button: 0, x: 30, y: 5 });
    send({ type: 'drag', button: 0, x: 40, y: 5 });
    await ui.waitFor(/^╭─{38}╮╭/m);
    await ui.press('?');
    send({ type: 'drag', button: 0, x: 45, y: 5 });
    await ui.press(KEY.esc);
    await ui.waitFor(/^╭─{28}╮╭/m);
    send({ type: 'release', button: 0, x: 45, y: 5 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await savedWidth()).toBe('auto');
    ui.app.unmount();
  });

  it('saves a width chosen while the daemon was away once it is back, and keeps it on screen', async () => {
    await addRepo();
    const c = await daemon.control.connect();
    await c.call('config.update', { patch: { dashboard: { reposWidth: 24 } } });
    c.close();
    const ui = mount();
    await ui.waitFor(/^╭─{22}╮╭/m);
    for (const conn of conns) conn.close(); // the daemon goes away; the dashboard reconnects
    await ui.press(']', ']', ']');
    await ui.waitFor(/^╭─{28}╮╭/m); // 30 columns
    await ui.waitFor('connected');
    await new Promise((r) => setTimeout(r, 100));
    expect(ui.screen()).toMatch(/^╭─{28}╮╭/m);
    const d = await daemon.control.connect();
    expect((await d.call<{ dashboard: { reposWidth: number } }>('config.get')).dashboard.reposWidth).toBe(30);
    d.close();
    ui.app.unmount();
  });

  it('keeps the counts on the repo row when the terminal is too short for the details panel', async () => {
    await addRepo();
    daemon.h.db.update(items).set({ seen: false, status: 'new' }).run(); // new work, not looked at
    const ui = mount({ columns: 140, rows: 20 });
    const s = await ui.waitFor(/octo\/repo +\d+ new/);
    expect(s).not.toContain('stars');
    ui.app.unmount();
  });

  it('underlines only the selected tab, not the gap before it', async () => {
    await addRepo();
    const level = chalk.level;
    chalk.level = 1; // colour is off in tests; the underline is what this checks
    onTestFinished(() => {
      chalk.level = level;
    });
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    const ESC = String.fromCharCode(27);
    // The underlined text in the raw frame (SGR 4 on, 24 off).
    const underlined = () =>
      [...ui.stdout.frame.matchAll(new RegExp(`${ESC}\\[4m([\\s\\S]*?)${ESC}\\[24m`, 'g'))].map((m) =>
        stripAnsi(m[1]!),
      );
    expect(underlined()).toContain('Issues 2');
    await ui.press(KEY.tab);
    await ui.waitFor('▸ Backlog (1)'); // the Pull requests tab
    expect(underlined()).toContain('Pull requests 1'); // was '   Pull requests 1'
    ui.app.unmount();
  });

  it('shows the items and the detail side by side on a medium terminal', async () => {
    await addRepo();
    const ui = mount({ columns: 100, rows: 30 });
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down);
    const s = await ui.waitFor('p  plan this item');
    expect(s).toContain('▾ Backlog (2)'); // the list stays in view
    expect(s).not.toContain('Repos');
    // The repo list takes the items' place while it has the focus.
    await ui.press(KEY.left);
    await ui.waitFor(/Repos[\s\S]*p {2}plan this item/);
    ui.app.unmount();
  });

  it('handles keys typed faster than the screen redraws against what they were typed into', async () => {
    await addRepo();
    const ui = mount();
    await ui.waitFor('▸ Backlog (2)');
    // Regression: the first letters went to the list (here "l" would do nothing and "a" would
    // ask to post), because the prompt wasn't on screen yet.
    // Each letter also builds on the one before (backspace included), not on a stale value.
    ui.burst('/', ...'label:bugs', KEY.backspace, KEY.enter);
    await ui.waitFor(/filter: label:bug[\s\S]*Crash on/);
    await ui.press(KEY.esc);

    // Safety: a "y" typed ahead never answers a confirmation that wasn't on screen yet.
    await ui.waitFor('▸ Backlog (2)');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.down);
    await ui.waitFor('[bug]');
    await ui.press('p');
    await ui.waitFor('Comment #');
    posted.length = 0;
    ui.burst('a', 'y');
    await ui.waitFor('Post this comment publicly to octo/repo#1 on GitHub?');
    await new Promise((r) => setTimeout(r, 300));
    expect(posted).toHaveLength(0);
    // Nor do keys typed ahead inside it: scrolling and "y" in one burst approve nothing.
    ui.burst(' ', ' ', 'y');
    await new Promise((r) => setTimeout(r, 300));
    expect(posted).toHaveLength(0);
    expect(ui.screen()).toContain('Post this comment publicly'); // still asking
    await ui.press('y');
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    ui.app.unmount();
  });

  it('keeps a filtered list inside its pane on a very short terminal', async () => {
    await addRepo();
    // 9 rows: the shortest the layout fits (a body of at least 6, with the header and footer).
    const ui = mount({ rows: 9 });
    await ui.waitFor('Nothing needs a look');
    await ui.press('/', ...'is:open', KEY.enter);
    // A pane with room for the tabs and one row: the filter line gives way, so nothing is drawn
    // over the tabs and the list stays inside the pane.
    const s = await ui.waitFor(/#\d {2}\S/);
    expect(s).toMatch(/│ Issues \d+ {3}Pull requests \d+ +│/);
    expect(s.trimEnd().split('\n').length).toBeLessThanOrEqual(9);
    expect(s.match(/#\d {2}\S/g)).toHaveLength(1);
    ui.app.unmount();
  });

  it('stacks panes on a narrow terminal and shows help', async () => {
    await addRepo();
    const ui = mount({ columns: 80, rows: 30 });
    await ui.waitFor('▸ Backlog (2)');
    expect(ui.screen()).not.toContain('Select an item');
    await ui.press(KEY.down, KEY.enter, KEY.down, KEY.enter);
    await ui.waitFor('p  plan this item');
    await ui.press(KEY.esc);
    await ui.waitFor('▾ Backlog (2)');
    await ui.press('?');
    const help = await ui.waitFor('review and post the draft (asks first)');
    expect(help).toContain('Move around');
    expect(help).toContain('Reply and file issues (nothing is posted until you confirm)');
    ui.app.unmount();
  });

  it('reconnects after the daemon connection drops', async () => {
    const ui = mount();
    await ui.waitFor('● connected');
    conns[0]!.close();
    await vi.waitFor(() => expect(conns.length).toBe(2));
    await ui.waitFor('● connected');
    ui.app.unmount();
  });
});

describe('connection handling', () => {
  it('closes a connection whose subscribe failed, so retries never pile up listeners', async () => {
    const closed: number[] = [];
    let attempts = 0;
    const fake = (n: number): Conn => ({
      call: async (method) => {
        if (method === 'subscribe') throw new Error('subscribe refused');
        return [];
      },
      onNotification: () => () => {},
      onClose: () => () => {},
      close: () => void closed.push(n),
    });
    const stdout = new FakeStdout(140, 30);
    const app = render(
      <Dashboard
        version="9.9.9"
        connect={async () => fake(++attempts)}
        openUrl={async () => {}}
        edit={async (t) => t}
        reconnectMs={10}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
        debug: true,
        patchConsole: false,
      },
    );
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(3));
    app.unmount();
    // Every failed attempt was closed.
    await vi.waitFor(() => expect(closed.length).toBeGreaterThanOrEqual(attempts - 1));
    expect(stripAnsi(stdout.frame)).toContain(
      'daemon offline, retrying: Unexpected error: subscribe refused',
    );
  });
});

describe('list window', () => {
  it('keeps the selection in view', () => {
    const list = Array.from({ length: 10 }, (_, i) => i);
    expect(window(list, 0, 4).map((x) => x.value)).toEqual([0, 1, 2, 3]);
    expect(window(list, 5, 4).map((x) => x.value)).toEqual([3, 4, 5, 6]);
    expect(window(list, 9, 4).map((x) => x.value)).toEqual([6, 7, 8, 9]);
    expect(window([1], 0, 10).map((x) => x.value)).toEqual([1]);
  });
});

describe('withRef', () => {
  it('leads with the ref unless the text names it already', () => {
    expect(withRef('Plan ready ($0.05).', 'octo/repo#1')).toBe('octo/repo#1: Plan ready ($0.05).');
    expect(withRef('Posted to octo/repo#1: https://x', 'octo/repo#1')).toBe(
      'Posted to octo/repo#1: https://x',
    );
    expect(withRef('Marked octo/repo#12 seen.', 'octo/repo#1')).toBe(
      'octo/repo#1: Marked octo/repo#12 seen.',
    );
    expect(withRef('Paused octo/repo.', 'octo/repo')).toBe('Paused octo/repo.');
    // Only the whole name: not a longer one it starts, nor a bare #n (a draft's number, say).
    expect(withRef('Cannot read octo/repo-docs.', 'octo/repo')).toBe(
      'octo/repo: Cannot read octo/repo-docs.',
    );
    expect(withRef('See octo/repo.js', 'octo/repo')).toBe('octo/repo: See octo/repo.js');
    expect(withRef('Draft #12 is gone.', '#12')).toBe('#12: Draft #12 is gone.');
    expect(withRef('octo/repo-docs and octo/repo differ', 'octo/repo')).toBe(
      'octo/repo-docs and octo/repo differ',
    );
  });
});

describe('confirmContent', () => {
  it('shows a lone carriage return as a line break, so a dialog cannot hide text it approves', () => {
    // A terminal would write the text after \r over the start of the line.
    const hidden = 'Here is my token: abc\rThanks, looks good!';
    const dialogs = [
      { type: 'post', draftId: 1, ref: 'o/r#1', what: 'comment', body: hidden, force: false },
      {
        type: 'fileIssue',
        draftId: 2,
        ref: 'o/r#1',
        repo: 'o/r',
        title: 'Hidden\rShown',
        body: hidden,
        duplicates: [],
        index: 1,
        count: 1,
      },
      { type: 'openPr', ref: 'o/r#1', branch: 'opencode/issue-1', body: hidden },
    ] as unknown as Confirm[];
    for (const c of dialogs) {
      const { lines } = confirmContent(c);
      expect(lines.join('\n')).not.toContain('\r');
      expect(lines).toContain('Thanks, looks good!');
    }
    expect(confirmContent(dialogs[1]!).lines).toContain('Title: Hidden Shown');
  });
});
