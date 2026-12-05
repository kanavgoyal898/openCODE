import { describe, expect, it } from 'vitest';
import {
  panelModel,
  parsePanelMessage,
  renderMarkdown,
  renderPanelHtml,
  safeUrl,
  type PanelAnalysis,
  type PanelData,
} from './panel-html.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');

const analysis = (over: Partial<PanelAnalysis>): PanelAnalysis => ({
  id: 1,
  stage: 'plan',
  model: 'sonnet',
  output: {},
  outputMd: null,
  userEdited: false,
  costUsd: 0.1,
  createdAt: '2026-12-05T11:00:00Z',
  ...over,
});

const data = (over: Partial<PanelData> = {}): PanelData => ({
  repo: { id: 1, owner: 'octo', name: 'repo', settings: {}, lastPolledAt: null },
  item: {
    id: 9,
    repoId: 1,
    number: 7,
    kind: 'issue',
    title: 'Crash on start',
    state: 'open',
    status: 'analyzed',
    starred: false,
    seen: true,
    htmlUrl: 'https://github.com/octo/repo/issues/7',
    author: 'alice',
    labels: ['bug'],
  },
  analyses: [],
  drafts: [],
  notes: [],
  implementation: null,
  ...over,
});

const html = (d: PanelData) =>
  renderPanelHtml(d, { nonce: 'N0NCE', cspSource: 'vscode-resource:', now: NOW });
const commands = (h: string) => [...h.matchAll(/data-cmd="([a-zA-Z]+)"/g)].map((m) => m[1]);

describe('renderMarkdown', () => {
  it('renders the common subset', () => {
    const out = renderMarkdown(
      [
        '## Steps',
        '1. Edit `src/a.ts`',
        '2. Run **tests**',
        '',
        '- one',
        '- [x] done',
        '',
        '> quoted',
        '',
        '```ts',
        'const x = 1 < 2;',
        '```',
        '',
        '| File | Why |',
        '| --- | --- |',
        '| a.ts | entry |',
        'See [docs](https://example.com/a?b=1&c=2) and _this_.',
      ].join('\n'),
    );
    expect(out).toContain('<h4>Steps</h4>');
    expect(out).toContain('<ol><li>Edit <code>src/a.ts</code></li><li>Run <strong>tests</strong></li></ol>');
    expect(out).toContain('<ul><li>one</li><li>☑ done</li></ul>');
    expect(out).toContain('<blockquote><p>quoted</p></blockquote>');
    expect(out).toContain('<pre><code>const x = 1 &lt; 2;</code></pre>');
    expect(out).toContain('<th>File</th>');
    expect(out).toContain('<td>entry</td>');
    expect(out).toContain('data-cmd="openUrl" data-href="https://example.com/a?b=1&amp;c=2">docs</a>');
    expect(out).toContain('<em>this</em>');
  });

  it('never emits markup from the text itself', () => {
    const evil = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(1)>',
      '[click](javascript:alert(1))',
      '[x](https://e.com/"onmouseover="alert(1))',
      '`<b>code</b>`',
      '```\n</code></pre><script>x</script>\n```',
    ].join('\n\n');
    const out = renderMarkdown(evil);
    expect(out).not.toMatch(/<script|<img|<b>/i); // no real tags, only escaped text
    expect(out).not.toMatch(/<[a-z]+[^>]*\son[a-z]+=/i); // no event-handler attributes on any tag
    expect(out).not.toMatch(/href="javascript/);
    expect(out).toContain('&lt;script&gt;');
    expect(out).toContain('[click](javascript:alert(1))'); // left as text, not a link
    expect(out).not.toMatch(/"onmouseover=/);
  });
});

describe('renderMarkdown links', () => {
  it('keeps link URLs intact (emphasis never reaches inside them)', () => {
    const out = renderMarkdown('[x](https://e.com/_a_/b**c**) and `_y_`');
    expect(out).toContain('data-href="https://e.com/_a_/b**c**">x</a>');
    expect(out).toContain('<code>_y_</code>');
  });
});

describe('parsePanelMessage', () => {
  it('accepts known commands and validates their arguments', () => {
    expect(parsePanelMessage({ cmd: 'plan' })).toEqual({ cmd: 'plan' });
    expect(parsePanelMessage({ cmd: 'postDraft', draftId: 3 })).toEqual({ cmd: 'postDraft', draftId: 3 });
    expect(parsePanelMessage({ cmd: 'openUrl', url: 'https://github.com/x' })).toEqual({
      cmd: 'openUrl',
      url: 'https://github.com/x',
    });
  });

  it('rejects anything else', () => {
    for (const bad of [
      null,
      'plan',
      { cmd: 'workbench.action.terminal.new' },
      { cmd: 'postDraft' },
      { cmd: 'postDraft', draftId: -1 },
      { cmd: 'postDraft', draftId: '3' },
      { cmd: 'openUrl', url: 'command:workbench.action.terminal.new' },
      { cmd: 'openUrl', url: 'file:///etc/passwd' },
      { cmd: 'openUrl', url: 'vscode://x' },
    ]) {
      expect(parsePanelMessage(bad)).toBeNull();
    }
    expect(safeUrl('not a url')).toBe(false);
  });
});

describe('renderPanelHtml', () => {
  it('locks the webview down: CSP with a nonce, no remote content', () => {
    const h = html(data());
    expect(h).toContain(`default-src 'none'; style-src 'nonce-N0NCE'; script-src 'nonce-N0NCE'`);
    expect(h).toContain('<script nonce="N0NCE">');
    expect(h).not.toMatch(/src="http|href="http/);
  });

  it('escapes item fields from GitHub', () => {
    const h = html(
      data({
        item: { ...data().item, title: '<img src=x onerror=1>', author: '"><script>', labels: ['<b>x</b>'] },
        notes: [{ id: 1, body: '<script>n</script>' }],
      }),
    );
    expect(h).not.toMatch(/<img src=x|"><script>|<b>x<\/b>|<script>n/i);
  });

  it('offers Plan when there is no plan yet', () => {
    const h = html(data());
    expect(commands(h)).toEqual(
      expect.arrayContaining(['plan', 'planDeep', 'triage', 'openOnGitHub', 'star']),
    );
    expect(commands(h)).not.toContain('implement');
    expect(h).toContain('No plan yet');
  });

  it('shows triage, the rendered plan, drafts and history once analysed', () => {
    const d = data({
      analyses: [
        analysis({
          id: 1,
          stage: 'triage',
          model: 'haiku',
          costUsd: 0.004,
          output: {
            relevant: true,
            category: 'bug',
            difficulty: 'easy',
            summary: 'App crashes',
            reason: 'Clear repro',
          },
        }),
        analysis({ id: 2, outputMd: '# Old plan', output: { effort: 'L' } }),
        analysis({
          id: 3,
          stage: 'refine',
          outputMd: '## Summary\nNull config',
          output: { effort: 'S' },
          userEdited: true,
        }),
      ],
      drafts: [
        {
          id: 5,
          type: 'comment',
          body: 'Thanks! **Question**',
          status: 'draft',
          githubUrl: null,
          userEdited: false,
        },
        {
          id: 4,
          type: 'comment',
          body: 'old',
          status: 'posted',
          githubUrl: 'https://github.com/c/1',
          userEdited: false,
        },
      ],
    });
    const h = html(d);
    expect(h).toContain('relevant');
    expect(h).toContain('difficulty: easy');
    expect(h).toContain('effort: S'); // from the newest plan
    expect(h).toContain('<h4>Summary</h4>');
    expect(h).not.toContain('Old plan');
    expect(h).toContain('edited by you');
    expect(h).toContain('<strong>Question</strong>');
    expect(h).toMatch(/data-cmd="postDraft" data-draft="5"/);
    expect(h).toContain('1 posted or discarded');
    expect(h).toContain('History · 3 runs · $0.20');
    expect(commands(h)).toEqual(expect.arrayContaining(['refine', 'plan', 'implement', 'openPlan']));
  });

  it('offers Open Pull Request only for a committed issue implementation with a PR draft', () => {
    const plan = analysis({ id: 2, outputMd: 'plan' });
    const prDraft = {
      id: 8,
      type: 'pr',
      body: 'fix: x',
      status: 'draft',
      githubUrl: null,
      userEdited: false,
    };
    const implementation = {
      record: {
        branch: 'opencode/issue-7',
        worktree: '/w',
        commitSha: 'a'.repeat(40),
        summary: 'Guarded null',
        tests: { command: 'npm test', passed: true, notes: '' },
        changes: [{ path: 'src/a.ts', what: 'guard' }],
      },
    };
    const ready = data({ analyses: [plan], drafts: [prDraft], implementation });
    expect(panelModel(ready).canOpenPr).toBe(true);
    const h = html(ready);
    expect(commands(h)).toEqual(
      expect.arrayContaining(['openPr', 'showImplementation', 'discardImplementation']),
    );
    expect(commands(h)).not.toContain('implement');
    expect(h).toContain('tests passed');
    expect(h).not.toMatch(/data-cmd="postDraft" data-draft="8"/); // PR descriptions are opened, not posted

    const noCommit = { record: { ...implementation.record, commitSha: null } };
    expect(
      panelModel(data({ analyses: [plan], drafts: [prDraft], implementation: noCommit })).canOpenPr,
    ).toBe(false);
    const pr = data({
      item: { ...data().item, kind: 'pr' },
      analyses: [plan],
      drafts: [prDraft],
      implementation,
    });
    expect(panelModel(pr).canOpenPr).toBe(false);
    expect(commands(html(pr))).not.toContain('openPr');
  });

  it('shows the GitHub update time, offers Re-implement after a no-op run, and disables clicked buttons', () => {
    const plan = analysis({ id: 2, outputMd: 'plan' });
    const noop = {
      record: { branch: 'opencode/issue-7', worktree: '/w', commitSha: null, summary: 'Nothing to do' },
    };
    const h = html(
      data({
        item: { ...data().item, ghUpdatedAt: '2026-11-14T12:00:00Z' },
        analyses: [plan],
        implementation: noop,
      }),
    );
    expect(h).toContain('updated on GitHub 21d ago');
    expect(h).toContain('Re-implement…');
    expect(h).toContain('el.disabled = true');
  });

  it('hides Done/Ignore for finished items and shows Unstar when starred', () => {
    const c = commands(html(data({ item: { ...data().item, status: 'done', starred: true } })));
    expect(c).toContain('unstar');
    expect(c).not.toContain('done');
    expect(c).not.toContain('ignore');
  });
});
