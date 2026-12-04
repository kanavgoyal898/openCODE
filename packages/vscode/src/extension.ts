import { execFile } from 'node:child_process';
import { opencodePaths, RpcError, VERSION } from '@opencode/core/rpc';
import * as vscode from 'vscode';
import { Connection } from './connection.js';
import { DocNotFoundError, readDoc, writeDoc, type Rpc } from './docs.js';
import {
  ACTIVE_STATUSES,
  GROUPS,
  repoChildren,
  statusText,
  view,
  type Node,
  type WireItem,
  type WireRepo,
} from './model.js';
import { docPath, parseDocPath, SCHEME, type DocTarget } from './uris.js';

type ItemNode = Extract<Node, { type: 'item' }>;
type RepoNode = Extract<Node, { type: 'repo' }>;

interface Analysis {
  id: number;
  stage: string;
  outputMd: string | null;
}
interface Draft {
  id: number;
  type: string;
  body: string;
  status: string;
}

export function activate(context: vscode.ExtensionContext): void {
  const cfg = () => vscode.workspace.getConfiguration('opencode');
  const home = cfg().get<string>('home')?.trim() || undefined;
  const paths = opencodePaths(home);
  const output = vscode.window.createOutputChannel('openCODE');
  const log = (l: string) => output.appendLine(`${new Date().toISOString()} ${l}`);

  const conn = new Connection({
    socketPath: paths.socket,
    client: `vscode/${VERSION}`,
    log,
    startDaemon: () => startDaemon(cfg().get<string>('cliPath') || 'opencode', paths.home, log),
  });
  const rpc: Rpc = (method, params) => conn.call(method, params);
  context.subscriptions.push({ dispose: () => conn.dispose() }, output);

  // ------------------------------------------------------------ tree
  const tree = new ItemsTree(rpc);
  const treeView = vscode.window.createTreeView('opencode.items', {
    treeDataProvider: tree,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  // ------------------------------------------------------------ documents (opencode:)
  const fs = new DocsFs(rpc);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(SCHEME, fs, { isCaseSensitive: true }),
    vscode.languages.registerCodeLensProvider(
      { scheme: SCHEME, pattern: '**/draft-*.md' },
      new DraftLenses(),
    ),
  );
  const openDoc = async (t: DocTarget) => {
    const uri = vscode.Uri.from({ scheme: SCHEME, path: docPath(t) });
    await vscode.window.showTextDocument(uri, { preview: false });
  };

  // ------------------------------------------------------------ status bar
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'opencode.items.focus';
  status.show();
  context.subscriptions.push(status);
  const updateStatus = debounce(async () => {
    if (conn.state !== 'connected') return;
    try {
      const [unseen, cost] = await Promise.all([
        rpc<WireItem[]>('items.list', { status: [...ACTIVE_STATUSES], unseen: true, limit: 500 }),
        rpc<{ today: number; budget: { limitUsd: number } }>('cost.summary'),
      ]);
      status.text = `$(eye) openCODE: ${statusText({ unseen: unseen.length }, cost.today)}`;
      status.tooltip = `Claude spend today: $${cost.today.toFixed(2)} of $${cost.budget.limitUsd.toFixed(2)}`;
    } catch (err) {
      log(`status: ${errorText(err)}`);
    }
  }, 300);
  const refreshAll = debounce(() => {
    tree.refresh();
    void updateStatus();
  }, 300);

  context.subscriptions.push({
    dispose: conn.onState((s) => {
      if (s === 'connected') {
        refreshAll();
      } else {
        status.text = s === 'connecting' ? '$(sync~spin) openCODE' : '$(debug-disconnect) openCODE: offline';
        status.tooltip =
          s === 'disconnected' ? 'The openCODE daemon is not reachable. Click to retry.' : undefined;
        status.command = s === 'disconnected' ? 'opencode.refresh' : 'opencode.items.focus';
        if (s === 'disconnected') tree.refresh();
      }
      if (s === 'connected') status.command = 'opencode.items.focus';
    }),
  });

  // ------------------------------------------------------------ daemon events
  context.subscriptions.push({
    dispose: conn.onEvent((method, params) => {
      if (['item.changed', 'repo.changed', 'repo.polled'].includes(method)) refreshAll();
      if (method === 'item.analyzed' && cfg().get<boolean>('notifications', true)) {
        const p = params as { itemId: number; ref: string; title: string; summary: string };
        void vscode.window
          .showInformationMessage(`openCODE · ${p.ref}: ${p.summary}`, 'Open Plan', 'Ignore')
          .then(async (choice) => {
            const target = parseRefToPlan(p.ref);
            if (choice === 'Open Plan' && target) await openDoc(target);
            if (choice === 'Ignore')
              await rpc('items.update', { id: p.itemId, patch: { status: 'ignored' } });
          });
      }
    }),
  });

  // ------------------------------------------------------------ commands
  const run = (id: string, fn: (...args: never[]) => Promise<unknown> | unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: never[]) => {
        try {
          await fn(...args);
        } catch (err) {
          log(`${id}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
          void vscode.window.showErrorMessage(`openCODE: ${errorText(err)}`);
        }
      }),
    );

  /** The item a command applies to: the tree node, or ask for `owner/name#12`. */
  const itemFrom = async (node?: Node): Promise<ItemNode | undefined> => {
    if (node?.type === 'item') return node;
    const ref = await vscode.window.showInputBox({
      prompt: 'Issue or PR (owner/name#12)',
      placeHolder: 'owner/name#12',
    });
    const m = ref && /^\s*([\w.-]+)\/([\w.-]+)#(\d+)\s*$/.exec(ref);
    if (!m) return undefined;
    const repo = await rpc<WireRepo | null>('repos.find', { owner: m[1], name: m[2] });
    if (!repo) throw new Error(`${m[1]}/${m[2]} is not watched`);
    const item = await rpc<WireItem | null>('items.find', { repoId: repo.id, number: Number(m[3]) });
    if (!item) throw new Error(`${ref.trim()} is not tracked yet`);
    return { type: 'item', repo, item };
  };
  const repoFrom = async (node?: Node): Promise<WireRepo | undefined> => {
    if (node && node.type !== 'message') return node.repo;
    const repos = await rpc<WireRepo[]>('repos.list');
    const pick = await vscode.window.showQuickPick(
      repos.map((r) => ({ label: `${r.owner}/${r.name}`, repo: r })),
      { placeHolder: 'Repository' },
    );
    return pick?.repo;
  };
  const planTarget = (n: ItemNode): DocTarget => ({
    kind: 'plan',
    owner: n.repo.owner,
    name: n.repo.name,
    number: n.item.number,
  });
  const progress = <T>(title: string, task: () => Promise<T>) =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
  const costNote = (r: { cached: boolean; costUsd: number }) =>
    r.cached ? 'from cache ($0)' : `$${r.costUsd.toFixed(3)}`;

  run('opencode.refresh', async () => {
    await conn.ensure();
    refreshAll();
  });
  run('opencode.addRepo', async () => {
    const input = await vscode.window.showInputBox({
      prompt: 'Repository to watch',
      placeHolder: 'owner/name or https://github.com/owner/name',
    });
    const m = input && /^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(input.trim());
    if (!m) return;
    const repo = await rpc<WireRepo>('repos.add', { owner: m[1], name: m[2] });
    void vscode.window.showInformationMessage(
      `Watching ${repo.owner}/${repo.name}. Items already open go to its Backlog and are not analysed automatically.`,
    );
    refreshAll();
  });
  run('opencode.removeRepo', async (node?: Node) => {
    const repo = await repoFrom(node);
    if (!repo) return;
    const ok = await vscode.window.showWarningMessage(
      `Stop watching ${repo.owner}/${repo.name} and delete its items, plans, drafts and notes?`,
      { modal: true },
      'Remove',
    );
    if (ok !== 'Remove') return;
    await rpc('repos.remove', { id: repo.id });
    refreshAll();
  });
  for (const [id, paused] of [
    ['opencode.pauseRepo', true],
    ['opencode.resumeRepo', null],
  ] as const) {
    run(id, async (node?: Node) => {
      const repo = await repoFrom(node);
      if (repo) await rpc('repos.update', { id: repo.id, patch: { settings: { paused } } });
      refreshAll();
    });
  }
  run('opencode.pollNow', async (node?: RepoNode) => {
    const repos = node ? [node.repo] : await rpc<WireRepo[]>('repos.list');
    await progress('openCODE: polling…', () =>
      Promise.all(repos.map((r) => rpc('repos.poll', { id: r.id }))),
    );
    refreshAll();
  });

  run('opencode.openItem', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    if (!n.item.seen) await rpc('items.update', { id: n.item.id, patch: { seen: true } });
    const plans = await rpc<Analysis[]>('analyses.list', { itemId: n.item.id });
    if (plans.some((a) => (a.stage === 'plan' || a.stage === 'refine') && a.outputMd)) {
      await openDoc(planTarget(n));
    } else {
      const choice = await vscode.window.showInformationMessage(
        `#${n.item.number} ${n.item.title}: no plan yet.`,
        'Plan',
        'Triage',
        'Open on GitHub',
      );
      if (choice === 'Plan') await vscode.commands.executeCommand('opencode.plan', n);
      if (choice === 'Triage') await vscode.commands.executeCommand('opencode.triage', n);
      if (choice === 'Open on GitHub') await vscode.commands.executeCommand('opencode.openOnGitHub', n);
    }
    refreshAll();
  });
  run('opencode.triage', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    const r = await progress(`openCODE: triaging #${n.item.number}…`, () =>
      rpc<{
        output: { relevant: boolean; category: string; difficulty: string; summary: string };
        cached: boolean;
        costUsd: number;
      }>('analyze.triage', { itemId: n.item.id }),
    );
    void vscode.window.showInformationMessage(
      `#${n.item.number}: ${r.output.relevant ? '' : 'not relevant · '}${r.output.category}, ${r.output.difficulty}. ${r.output.summary} (${costNote(r)})`,
    );
    refreshAll();
  });
  for (const [id, tier, label] of [
    ['opencode.plan', 'plan', 'planning'],
    ['opencode.planDeep', 'deep', 'planning with the deep model'],
  ] as const) {
    run(id, async (node?: Node) => {
      const n = await itemFrom(node);
      if (!n) return;
      const r = await progress(`openCODE: ${label} #${n.item.number} (this can take a few minutes)…`, () =>
        rpc<{ cached: boolean; costUsd: number; drafts: Draft[] }>('analyze.plan', {
          itemId: n.item.id,
          tier,
        }),
      );
      await openDoc(planTarget(n));
      void vscode.window.showInformationMessage(
        `Plan ready (${costNote(r)}).${r.drafts.length ? ` ${r.drafts.length} draft(s) created — nothing is posted until you approve.` : ''}`,
      );
      refreshAll();
    });
  }
  run('opencode.refine', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    const message = await vscode.window.showInputBox({
      prompt: `How should the plan for #${n.item.number} change?`,
      placeHolder: 'e.g. keep it smaller; no new dependencies',
    });
    if (!message?.trim()) return;
    const r = await progress(`openCODE: refining #${n.item.number}…`, () =>
      rpc<{ cached: boolean; costUsd: number }>('analyze.refine', { itemId: n.item.id, message }),
    );
    await openDoc(planTarget(n));
    void vscode.window.showInformationMessage(`Plan refined (${costNote(r)}).`);
  });
  run('opencode.openDraft', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    const drafts = await rpc<Draft[]>('drafts.list', { itemId: n.item.id, status: 'draft' });
    if (!drafts.length)
      return void vscode.window.showInformationMessage('No drafts for this item. Run a plan first.');
    const pick =
      drafts.length === 1
        ? drafts[0]
        : (
            await vscode.window.showQuickPick(
              drafts.map((d) => ({ label: `#${d.id} ${d.type}`, detail: d.body.slice(0, 120), d })),
              { placeHolder: 'Draft' },
            )
          )?.d;
    if (pick) {
      await openDoc({
        kind: 'draft',
        owner: n.repo.owner,
        name: n.repo.name,
        number: n.item.number,
        draftId: pick.id,
      });
    }
  });
  run('opencode.discardDraft', async (draftId?: number) => {
    if (typeof draftId !== 'number') return;
    const ok = await vscode.window.showWarningMessage(
      `Discard draft #${draftId}?`,
      { modal: true },
      'Discard',
    );
    if (ok !== 'Discard') return;
    await rpc('drafts.discard', { id: draftId });
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });
  for (const [id, patch] of [
    ['opencode.ignore', { status: 'ignored' }],
    ['opencode.done', { status: 'done' }],
    ['opencode.star', { starred: true }],
    ['opencode.unstar', { starred: false }],
  ] as const) {
    run(id, async (node?: Node) => {
      const n = await itemFrom(node);
      if (n) await rpc('items.update', { id: n.item.id, patch });
      refreshAll();
    });
  }
  run('opencode.openOnGitHub', async (node?: Node) => {
    const n = await itemFrom(node);
    if (n?.item.htmlUrl) await vscode.env.openExternal(vscode.Uri.parse(n.item.htmlUrl));
  });
  run('opencode.editProfile', async (node?: Node) => {
    const repo = await repoFrom(node);
    if (repo) await openDoc({ kind: 'profile', owner: repo.owner, name: repo.name });
  });
  run('opencode.rebuildProfile', async (node?: Node) => {
    const repo = await repoFrom(node);
    if (!repo) return;
    const r = await progress(`openCODE: building the ${repo.owner}/${repo.name} profile…`, () =>
      rpc<{ decision: { action: string }; costUsd: number }>('profile.rebuild', { repoId: repo.id }),
    );
    void vscode.window.showInformationMessage(`Profile: ${r.decision.action} ($${r.costUsd.toFixed(3)}).`);
  });
  run('opencode.showCost', async () => {
    const c = await rpc<{
      today: number;
      last7Days: number;
      budget: { limitUsd: number; remainingUsd: number };
    }>('cost.summary');
    void vscode.window.showInformationMessage(
      `Claude spend today: $${c.today.toFixed(2)} of $${c.budget.limitUsd.toFixed(2)} ($${c.budget.remainingUsd.toFixed(2)} left). Last 7 days: $${c.last7Days.toFixed(2)}.`,
    );
  });
  run('opencode.showLog', () => output.show());

  // Connect in the background; the tree shows a retry hint if the daemon can't be reached.
  void conn.ensure().catch((err: unknown) => log(`connect: ${errorText(err)}`));
}

export function deactivate(): void {}

// ------------------------------------------------------------------ providers

class ItemsTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly rpc: Rpc) {}

  refresh(): void {
    this.changed.fire(undefined);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const v = view(node);
    const item = new vscode.TreeItem(
      v.label,
      v.collapsible === 'none'
        ? vscode.TreeItemCollapsibleState.None
        : v.collapsible === 'expanded'
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
    );
    item.id = v.id;
    item.description = v.description;
    item.tooltip = v.tooltip;
    item.contextValue = v.contextValue;
    if (v.icon) item.iconPath = new vscode.ThemeIcon(v.icon);
    if (v.command) item.command = { command: v.command.id, title: v.label, arguments: v.command.args };
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    try {
      if (!node) {
        const repos = await this.rpc<WireRepo[]>('repos.list');
        return repos.length
          ? repos.map((repo) => ({ type: 'repo', repo }))
          : [{ type: 'message', text: 'Add a repository to watch…', command: 'opencode.addRepo' }];
      }
      if (node.type === 'repo') {
        const items = await this.rpc<WireItem[]>('items.list', {
          repoId: node.repo.id,
          status: [...ACTIVE_STATUSES],
          limit: 200,
        });
        return repoChildren(node.repo, items);
      }
      if (node.type === 'group') {
        const items = await this.rpc<WireItem[]>('items.list', {
          repoId: node.repo.id,
          status: GROUPS[node.group].statuses,
          limit: 200,
        });
        return items.length
          ? items.map((item) => ({ type: 'item', repo: node.repo, item }))
          : [{ type: 'message', text: 'Empty' }];
      }
      return [];
    } catch (err) {
      return [
        {
          type: 'message',
          text: `openCODE daemon unavailable (${errorText(err)}). Click to retry.`,
          command: 'opencode.refresh',
        },
      ];
    }
  }
}

/** `opencode:` documents: profile.md, plan.md and draft-N.md, read and saved through the daemon. */
class DocsFs implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private readonly mtimes = new Map<string, number>();

  constructor(private readonly rpc: Rpc) {}

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  private target(uri: vscode.Uri): DocTarget {
    const t = parseDocPath(uri.path);
    if (!t) throw vscode.FileSystemError.FileNotFound(uri);
    return t;
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const text = await this.readText(uri);
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: this.mtimes.get(uri.path) ?? Date.now(),
      size: Buffer.byteLength(text),
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return Buffer.from(await this.readText(uri), 'utf8');
  }

  private async readText(uri: vscode.Uri): Promise<string> {
    try {
      return await readDoc(this.rpc, this.target(uri));
    } catch (err) {
      if (err instanceof DocNotFoundError) throw vscode.FileSystemError.FileNotFound(uri);
      if (err instanceof RpcError && err.type === 'NotFoundError')
        throw vscode.FileSystemError.FileNotFound(uri);
      throw err;
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    await writeDoc(this.rpc, this.target(uri), Buffer.from(content).toString('utf8'));
    this.mtimes.set(uri.path, Date.now());
    this.changed.fire([{ type: vscode.FileChangeType.Changed, uri }]);
  }

  readDirectory(): never {
    throw vscode.FileSystemError.NoPermissions('openCODE documents cannot be listed');
  }
  createDirectory(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
  delete(): never {
    throw vscode.FileSystemError.NoPermissions('Use the openCODE commands to discard drafts');
  }
  rename(): never {
    throw vscode.FileSystemError.NoPermissions();
  }
}

/** On a draft: say what will happen, and offer Discard (posting arrives with approval actions). */
class DraftLenses implements vscode.CodeLensProvider {
  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const t = parseDocPath(doc.uri.path);
    if (t?.kind !== 'draft') return [];
    const top = new vscode.Range(0, 0, 0, 0);
    return [
      new vscode.CodeLens(top, {
        title: '$(edit) Draft: edit freely and save; nothing is posted without your approval',
        command: '',
      }),
      new vscode.CodeLens(top, {
        title: '$(trash) Discard draft',
        command: 'opencode.discardDraft',
        arguments: [t.draftId],
      }),
    ];
  }
}

// ------------------------------------------------------------------ helpers

function startDaemon(cli: string, home: string, log: (l: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      cli,
      ['daemon', 'start'],
      { env: { ...process.env, OPENCODE_HOME: home }, timeout: 30_000 },
      (err, stdout, stderr) => {
        if (stdout.trim()) log(stdout.trim());
        if (!err) return resolve();
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return reject(
            new Error(
              `The openCODE CLI ("${cli}") was not found. Install it, or set "opencode.cliPath" in your settings.`,
            ),
          );
        }
        reject(new Error(stderr.trim() || err.message));
      },
    );
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseRefToPlan(ref: string): DocTarget | null {
  const m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(ref);
  return m ? { kind: 'plan', owner: m[1]!, name: m[2]!, number: Number(m[3]) } : null;
}

function debounce<A extends unknown[]>(fn: (...a: A) => unknown, ms: number): (...a: A) => void {
  let t: NodeJS.Timeout | undefined;
  return (...a: A) => {
    clearTimeout(t);
    t = setTimeout(() => void fn(...a), ms);
  };
}
