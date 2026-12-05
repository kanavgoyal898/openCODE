import { execFile } from 'node:child_process';
import {
  draftBodyHash,
  opencodePaths,
  RpcError,
  RpcErrorCode,
  showDeceptiveChars,
  VERSION,
} from '@opencode/core/rpc';
import * as vscode from 'vscode';
import { Connection, type ConnectionState } from './connection.js';
import { DocNotFoundError, readDoc, writeDoc, type Rpc } from './docs.js';
import { DocVersions, expandHome } from './docstate.js';
import {
  ACTIVE_STATUSES,
  FILTER_HELP,
  GROUPS,
  isEmptyFilter,
  matchesFilter,
  offlineNode,
  parseFilter,
  filteredRepoChildren,
  kindChildren,
  repoChildren,
  statusText,
  view,
  type ItemFilter,
  type Node,
  type RepoCounts,
  type TriageSummary,
  type WireItem,
  type WireRepo,
} from './model.js';
import { ItemPanels } from './panel.js';
import type { PanelMessage } from './panel-html.js';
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
  const paths = opencodePaths(expandHome(cfg().get<string>('home')));
  const output = vscode.window.createOutputChannel('openCODE');
  const log = (l: string) => output.appendLine(`${new Date().toISOString()} ${l}`);

  const conn = new Connection({
    socketPath: paths.socket,
    client: `vscode/${VERSION}`,
    log,
    startDaemon: () => startDaemon(cfg().get<string>('cliPath') || 'opencode', paths.home, log),
  });
  const rpc: Rpc = (method, params) => conn.call(method, params);
  context.subscriptions.push(
    { dispose: () => conn.dispose() },
    output,
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (!e.affectsConfiguration('opencode.home')) return;
      const choice = await vscode.window.showInformationMessage(
        'openCODE: reload the window to use the new data directory.',
        'Reload Window',
      );
      if (choice) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }),
  );

  // ------------------------------------------------------------ tree
  const tree = new ItemsTree(rpc, () => conn.state, log);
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

  // ------------------------------------------------------------ item detail panels
  // Buttons in the panel reuse the regular commands (same confirmations and approvals).
  const PANEL_TO_COMMAND: Partial<Record<PanelMessage['cmd'], string>> = {
    plan: 'opencode.plan',
    planDeep: 'opencode.planDeep',
    triage: 'opencode.triage',
    refine: 'opencode.refine',
    implement: 'opencode.implement',
    showImplementation: 'opencode.showImplementation',
    discardImplementation: 'opencode.discardImplementation',
    openPr: 'opencode.openPr',
    openOnGitHub: 'opencode.openOnGitHub',
    star: 'opencode.star',
    unstar: 'opencode.unstar',
    ignore: 'opencode.ignore',
    done: 'opencode.done',
  };
  const panels = new ItemPanels(
    rpc,
    async ({ repo, item }, msg) => {
      const ref = `${repo.owner}/${repo.name}#${item.number}`;
      const target = { owner: repo.owner, name: repo.name, number: item.number };
      try {
        switch (msg.cmd) {
          case 'openUrl':
            await vscode.env.openExternal(vscode.Uri.parse(msg.url));
            return;
          case 'openPlan':
            await openDoc({ kind: 'plan', ...target });
            return;
          case 'editDraft': {
            const d = await rpc<Draft>('drafts.get', { id: msg.draftId });
            await openDoc({
              kind: 'draft',
              ...target,
              draftId: d.id,
              ...(d.type === 'pr' ? { draftKind: 'pr' as const } : {}),
            });
            return;
          }
          case 'postDraft':
          case 'discardDraft':
            await vscode.commands.executeCommand(`opencode.${msg.cmd}`, msg.draftId);
            return;
          default: {
            const command = PANEL_TO_COMMAND[msg.cmd];
            if (!command) return;
            // Only these accept options; the panel shows the plan itself, so don't also open the file.
            const quiet = msg.cmd === 'plan' || msg.cmd === 'planDeep' || msg.cmd === 'refine';
            await vscode.commands.executeCommand(command, ref, ...(quiet ? [{ fromPanel: true }] : []));
          }
        }
      } catch (err) {
        void vscode.window.showErrorMessage(`openCODE: ${errorText(err)}`);
      }
    },
    log,
  );
  context.subscriptions.push(panels);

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
      treeView.badge = unseen.length
        ? {
            value: unseen.length,
            tooltip: `${unseen.length} new or updated item${unseen.length === 1 ? '' : 's'}`,
          }
        : undefined;
      status.tooltip = `Claude spend today: $${cost.today.toFixed(2)} of $${cost.budget.limitUsd.toFixed(2)}`;
    } catch (err) {
      treeView.badge = undefined;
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
        treeView.badge = undefined; // counts from before the disconnect may be stale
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
      if (method === 'item.changed' || method === 'item.analyzed') {
        panels.refresh((params as { itemId?: number } | undefined)?.itemId);
      } else if (method === 'repo.polled' || method === 'repo.changed') {
        panels.refresh();
      }
      if (method === 'item.analyzed' && cfg().get<boolean>('notifications', true)) {
        const p = params as { itemId: number; ref: string; action: string; summary: string };
        // Only a planned item has a plan to open; a triaged one (lazy repo, held plan) offers Plan.
        const primary = p.action === 'planned' ? 'Open Plan' : 'Plan';
        void (async () => {
          try {
            const choice = await vscode.window.showInformationMessage(
              `openCODE · ${p.ref}: ${p.summary}`,
              primary,
              'Ignore',
            );
            const target = parseRefToPlan(p.ref);
            if (choice === 'Open Plan' && target) await openDoc(target);
            if (choice === 'Plan') await vscode.commands.executeCommand('opencode.plan', p.ref);
            if (choice === 'Ignore') {
              await rpc('items.update', { id: p.itemId, patch: { status: 'ignored' } });
            }
          } catch (err) {
            log(`notification: ${errorText(err)}`);
            void vscode.window.showErrorMessage(`openCODE: ${errorText(err)}`);
          }
        })();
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
  /** Also accepts an `owner/name#12` string (used by notifications). */
  const itemFrom = async (node?: Node | string): Promise<ItemNode | undefined> => {
    if (typeof node === 'object' && node.type === 'item') return node;
    const ref =
      typeof node === 'string'
        ? node
        : await vscode.window.showInputBox({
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
  run('opencode.filter', async () => {
    const query = await vscode.window.showInputBox({
      title: 'Filter openCODE items',
      prompt: FILTER_HELP,
      placeHolder: 'e.g. is:unseen label:bug crash',
      value: tree.filter?.query ?? '',
    });
    if (query === undefined) return;
    tree.setFilter(query.trim() || null);
    treeView.description = tree.filter ? `filter: ${tree.filter.query}` : undefined;
    await vscode.commands.executeCommand('setContext', 'opencode.filtered', Boolean(tree.filter));
  });
  run('opencode.clearFilter', async () => {
    tree.setFilter(null);
    treeView.description = undefined;
    await vscode.commands.executeCommand('setContext', 'opencode.filtered', false);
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
    await panels.show(n);
    refreshAll();
  });
  run('opencode.openPlan', async (node?: Node) => {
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
    run(id, async (node?: Node, opts?: { fromPanel?: boolean }) => {
      const n = await itemFrom(node);
      if (!n) return;
      const r = await progress(`openCODE: ${label} #${n.item.number} (this can take a few minutes)…`, () =>
        rpc<{ cached: boolean; costUsd: number; drafts: Draft[] }>('analyze.plan', {
          itemId: n.item.id,
          tier,
        }),
      );
      if (!opts?.fromPanel) await openDoc(planTarget(n));
      void vscode.window.showInformationMessage(
        `Plan ready (${costNote(r)}).${r.drafts.length ? ` ${r.drafts.length} draft(s) created — nothing is posted until you approve.` : ''}`,
      );
      refreshAll();
    });
  }
  run('opencode.refine', async (node?: Node, opts?: { fromPanel?: boolean }) => {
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
    if (!opts?.fromPanel) await openDoc(planTarget(n));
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
        ...(pick.type === 'pr' ? { draftKind: 'pr' as const } : {}),
      });
    }
  });
  // The approval action: the only way the extension writes to GitHub (AGENTS.md §6.1).
  run('opencode.postDraft', async (draftId?: number, uriText?: string) => {
    if (typeof draftId !== 'number') return;
    const doc = uriText
      ? vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriText)
      : undefined;
    if (doc?.isDirty) {
      const save = await vscode.window.showWarningMessage(
        'This draft has unsaved changes. Save them and continue?',
        { modal: true },
        'Save',
      );
      if (save !== 'Save' || !(await doc.save())) return;
    }
    const d = await rpc<Draft & { itemId: number }>('drafts.get', { id: draftId });
    if (d.status !== 'draft') throw new Error(`Draft #${d.id} is already ${d.status}`);
    if (d.type === 'pr')
      throw new Error(`Draft #${d.id} is a pull request description; it is used when opening a PR`);
    const { item, repo } = await rpc<{ item: WireItem; repo: WireRepo }>('items.get', { id: d.itemId });
    const ref = `${repo.owner}/${repo.name}#${item.number}`;
    const what = d.type === 'review' ? 'review' : 'comment';
    const ok = await vscode.window.showWarningMessage(
      `Post this ${what} publicly to ${ref} on GitHub?`,
      // The full text, with any control characters made visible: approve exactly what is posted.
      { modal: true, detail: showDeceptiveChars(d.body) },
      'Post',
    );
    if (ok !== 'Post') return;
    // The hash pins the text just shown: if the draft changed meanwhile, nothing is posted.
    const post = (force: boolean) =>
      progress(`openCODE: posting to ${ref}…`, () =>
        rpc<{ url: string }>('drafts.post', { id: d.id, bodyHash: draftBodyHash(d.body), force }),
      );
    let r: { url: string };
    try {
      r = await post(false);
    } catch (err) {
      if (!(err instanceof RpcError && err.data?.type === 'PostBlockedError')) throw err;
      const choice = await vscode.window.showWarningMessage(
        'An earlier attempt to post here did not finish, so it may already be on GitHub.',
        { modal: true, detail: `${err.message}\n\nCheck the item on GitHub first.` },
        'Open on GitHub',
        'I checked: Post Anyway',
      );
      if (choice === 'Open on GitHub' && item.htmlUrl)
        await vscode.env.openExternal(vscode.Uri.parse(item.htmlUrl));
      if (choice !== 'I checked: Post Anyway') return;
      r = await post(true);
    }
    if (doc) {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
    refreshAll();
    const open = await vscode.window.showInformationMessage(`Posted to ${ref}.`, 'Open on GitHub');
    if (open) await vscode.env.openExternal(vscode.Uri.parse(r.url));
  });
  // Approved implementation runs (AGENTS.md §6.2): edits code in a worktree, never pushes.
  interface Impl {
    record: { branch: string; worktree: string; commitSha: string | null; summary: string };
  }
  const showDiff = async (n: ItemNode) => {
    const { diff } = await rpc<{ diff: string }>('implement.diff', { itemId: n.item.id });
    const doc = await vscode.workspace.openTextDocument({
      content: diff || '(no changes)',
      language: 'diff',
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  };
  const openWorktree = (path: string) =>
    vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow: true });
  const offerImplementation = async (n: ItemNode, impl: Impl['record'], prefix: string) => {
    const choice = await vscode.window.showInformationMessage(
      `${prefix}${impl.commitSha ? ` on ${impl.branch}` : ' (no changes)'}: ${impl.summary}`,
      ...(impl.commitSha ? ['Show Diff', 'Open Worktree'] : []),
    );
    if (choice === 'Show Diff') await showDiff(n);
    if (choice === 'Open Worktree') await openWorktree(impl.worktree);
  };
  run('opencode.implement', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    const existing = await rpc<Impl | null>('implement.get', { itemId: n.item.id });
    let restart = false;
    if (existing) {
      const again = await vscode.window.showWarningMessage(
        `#${n.item.number} is already implemented on ${existing.record.branch}.`,
        { modal: true },
        'Show It',
        'Start Over',
      );
      if (again === 'Show It') return offerImplementation(n, existing.record, 'Implementation');
      if (again !== 'Start Over') return;
      restart = true;
    }
    const ok = await vscode.window.showWarningMessage(
      `Implement the approved plan for #${n.item.number}?`,
      {
        modal: true,
        detail:
          `Claude will edit files and run commands (including ${n.repo.owner}/${n.repo.name}'s own build and test ` +
          `scripts) in a separate git worktree on your machine, then commit the result locally on ` +
          `opencode/${n.item.kind}-${n.item.number}. Nothing is pushed or posted.`,
      },
      'Implement',
    );
    if (ok !== 'Implement') return;
    const r = await progress(`openCODE: implementing #${n.item.number} (this can take a while)…`, () =>
      rpc<{ output: Impl['record']; costUsd: number }>('implement.run', { itemId: n.item.id, restart }),
    );
    refreshAll();
    await offerImplementation(n, r.output, `Implemented #${n.item.number} ($${r.costUsd.toFixed(2)})`);
  });
  run('opencode.showImplementation', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    const cur = await rpc<Impl | null>('implement.get', { itemId: n.item.id });
    if (!cur)
      return void vscode.window.showInformationMessage(`#${n.item.number} has no implementation yet.`);
    await offerImplementation(n, cur.record, 'Implementation');
  });
  run('opencode.discardImplementation', async (node?: Node) => {
    const n = await itemFrom(node);
    if (!n) return;
    const cur = await rpc<Impl | null>('implement.get', { itemId: n.item.id });
    if (!cur) return;
    const ok = await vscode.window.showWarningMessage(
      `Delete the worktree and local branch ${cur.record.branch}?`,
      { modal: true },
      'Discard',
    );
    if (ok !== 'Discard') return;
    await rpc('implement.discard', { itemId: n.item.id });
    refreshAll();
  });
  // Last approval action: push the implementation (forking if needed) and open the PR.
  run('opencode.openPr', async (node?: Node | string, uriText?: string) => {
    const n = await itemFrom(node);
    if (!n) return;
    const cur = await rpc<Impl | null>('implement.get', { itemId: n.item.id });
    if (!cur?.record.commitSha) throw new Error(`#${n.item.number} has no implementation to open yet`);
    const doc = uriText
      ? vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriText)
      : undefined;
    if (doc?.isDirty) {
      const save = await vscode.window.showWarningMessage(
        'The PR description has unsaved changes. Save them and continue?',
        { modal: true },
        'Save',
      );
      if (save !== 'Save' || !(await doc.save())) return;
    }
    const [d] = await rpc<Draft[]>('drafts.list', { itemId: n.item.id, type: 'pr', status: 'draft' });
    if (!d) throw new Error('No PR description draft; re-run the implementation');
    const ref = `${n.repo.owner}/${n.repo.name}`;
    const ok = await vscode.window.showWarningMessage(
      `Push ${cur.record.branch} (to your fork, created if needed) and open this pull request on ${ref}?`,
      { modal: true, detail: showDeceptiveChars(d.body) },
      'Open Pull Request',
      'Open as Draft PR',
    );
    if (!ok) return;
    const r = await progress(`openCODE: opening a pull request on ${ref}…`, () =>
      rpc<{ url: string; reused: boolean; warning?: string }>('pr.open', {
        itemId: n.item.id,
        bodyHash: draftBodyHash(d.body),
        draft: ok === 'Open as Draft PR',
      }),
    );
    if (doc) {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
    refreshAll();
    if (r.warning) void vscode.window.showWarningMessage(`openCODE: ${r.warning}`);
    const open = await vscode.window.showInformationMessage(
      r.reused ? `Updated the open pull request on ${ref}.` : `Pull request opened on ${ref}.`,
      'Open on GitHub',
    );
    if (open) await vscode.env.openExternal(vscode.Uri.parse(r.url));
  });
  run('opencode.discardDraft', async (draftId?: number, uriText?: string) => {
    if (typeof draftId !== 'number') return;
    const ok = await vscode.window.showWarningMessage(
      `Discard draft #${draftId}?`,
      { modal: true },
      'Discard',
    );
    if (ok !== 'Discard') return;
    await rpc('drafts.discard', { id: draftId });
    // Drop unsaved edits too (a discarded draft can't be saved), then close its editor.
    const doc = uriText && vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriText);
    if (doc) {
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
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
    type Rebuild = { decision: { action: string; reason: string }; costUsd: number };
    const rebuild = (force: boolean) =>
      progress(`openCODE: building the ${repo.owner}/${repo.name} profile…`, () =>
        rpc<Rebuild>('profile.rebuild', { repoId: repo.id, force }),
      );
    let r = await rebuild(false);
    if (r.decision.action === 'skip' || r.decision.action === 'conflict') {
      const edited = r.decision.action === 'conflict';
      const force = await vscode.window.showWarningMessage(
        `The profile was not rebuilt: ${r.decision.reason}. Rebuild it from scratch anyway?` +
          (edited ? ' This replaces your edits.' : ' This calls Claude.'),
        { modal: true },
        'Rebuild',
      );
      if (force !== 'Rebuild') return;
      r = await rebuild(true);
    }
    void vscode.window.showInformationMessage(
      `Profile ${r.decision.action === 'refresh' ? 'refreshed' : 'rebuilt'} ($${r.costUsd.toFixed(3)}).`,
    );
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

  constructor(
    private readonly rpc: Rpc,
    private readonly state: () => ConnectionState,
    private readonly log: (line: string) => void,
  ) {}

  /** Active sidebar filter (see `parseFilter`); null when showing everything. */
  filter: { query: string; parsed: ItemFilter } | null = null;

  refresh(): void {
    this.changed.fire(undefined);
  }

  setFilter(query: string | null): void {
    const parsed = query ? parseFilter(query) : null;
    this.filter = query && parsed && !isEmptyFilter(parsed) ? { query, parsed } : null;
    this.refresh();
  }

  /**
   * Badges and counts are optional extras: an older daemon without these methods just shows
   * none. Any other failure is logged, not hidden.
   */
  private optional<T>(method: string, fallback: T) {
    return (err: unknown): T => {
      if (!(err instanceof RpcError && err.code === RpcErrorCode.MethodNotFound)) {
        this.log(`${method}: ${errorText(err)}`);
      }
      return fallback;
    };
  }

  /** Latest triage per item (requests chunked to the daemon's 1000-id limit). */
  private async triageFor(items: WireItem[]): Promise<Record<number, TriageSummary>> {
    const out: Record<number, TriageSummary> = {};
    for (let i = 0; i < items.length; i += 1000) {
      const chunk = items.slice(i, i + 1000).map((x) => x.id);
      Object.assign(
        out,
        await this.rpc<Record<number, TriageSummary>>('items.triage', { itemIds: chunk }).catch(
          this.optional('items.triage', {}),
        ),
      );
    }
    return out;
  }

  private async countsFor(repoId: number): Promise<RepoCounts | undefined> {
    return this.rpc<RepoCounts>('items.counts', { repoId }).catch(this.optional('items.counts', undefined));
  }

  /** Every item of a repo, paged (the daemon returns at most 500 per call). */
  private async allItems(repoId: number): Promise<WireItem[]> {
    const all: WireItem[] = [];
    for (let offset = 0; offset < 20_000; offset += 500) {
      const page = await this.rpc<WireItem[]>('items.list', { repoId, limit: 500, offset });
      all.push(...page);
      if (page.length < 500) break;
    }
    return all;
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
    if (v.tooltipMarkdown) {
      const md = new vscode.MarkdownString(v.tooltipMarkdown, true); // theme icons only; untrusted
      md.isTrusted = false;
      md.supportHtml = false;
      item.tooltip = md;
    } else {
      item.tooltip = v.tooltip;
    }
    item.contextValue = v.contextValue;
    if (v.icon) {
      item.iconPath = new vscode.ThemeIcon(
        v.icon,
        v.iconColor ? new vscode.ThemeColor(v.iconColor) : undefined,
      );
    }
    if (v.command) item.command = { command: v.command.id, title: v.label, arguments: v.command.args };
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    // Never call the daemon from here while offline: that would (re)start it on every refresh.
    // Reconnecting is left to the backoff timer and explicit user actions.
    const state = this.state();
    if (state !== 'connected') return node ? [] : [offlineNode(state)];
    try {
      if (!node) {
        const repos = await this.rpc<WireRepo[]>('repos.list');
        const nodes: Node[] = await Promise.all(
          repos.map(async (repo): Promise<Node> => ({
            type: 'repo',
            repo,
            counts: await this.countsFor(repo.id),
          })),
        );
        const banner: Node[] = this.filter
          ? [
              {
                type: 'message',
                key: 'filter',
                text: `Filtered: ${this.filter.query} (click to clear)`,
                command: 'opencode.clearFilter',
              },
            ]
          : [];
        return repos.length
          ? [...banner, ...nodes]
          : [
              {
                type: 'message',
                key: 'add',
                text: 'Add a repository to watch…',
                command: 'opencode.addRepo',
              },
            ];
      }
      if (node.type === 'repo') {
        if (this.filter) {
          // Search everything in the repo (active, backlog and closed), not only what's expanded.
          const all = await this.allItems(node.repo.id);
          const triage = await this.triageFor(all);
          const hits = all.filter((i) => matchesFilter(i, triage[i.id], this.filter!.parsed));
          return hits.length
            ? filteredRepoChildren(node.repo, hits)
            : [{ type: 'message', key: `${node.repo.id}:nomatch`, text: 'No matching items' }];
        }
        // Fresh counts, so the tab counts agree with what the tabs list now.
        return repoChildren(node.repo, await this.countsFor(node.repo.id));
      }
      if (node.type === 'kind') {
        if (node.matches) {
          const triage = await this.triageFor(node.matches);
          return node.matches.map((item): Node => ({
            type: 'item',
            repo: node.repo,
            item,
            triage: triage[item.id],
          }));
        }
        const [items, counts] = await Promise.all([
          this.rpc<WireItem[]>('items.list', {
            repoId: node.repo.id,
            kind: node.kind,
            status: [...ACTIVE_STATUSES],
            limit: 200,
          }),
          this.countsFor(node.repo.id),
        ]);
        return kindChildren(node.repo, node.kind, items, {
          triage: await this.triageFor(items),
          counts: counts?.byKind?.[node.kind],
        });
      }
      if (node.type === 'group') {
        const items = await this.rpc<WireItem[]>('items.list', {
          repoId: node.repo.id,
          kind: node.kind,
          status: GROUPS[node.group].statuses,
          limit: 200,
        });
        const triage = await this.triageFor(items);
        return items.length
          ? items.map((item): Node => ({ type: 'item', repo: node.repo, item, triage: triage[item.id] }))
          : [{ type: 'message', key: `${node.repo.id}:${node.kind}:${node.group}:empty`, text: 'Empty' }];
      }
      return [];
    } catch (err) {
      return [
        {
          type: 'message',
          key: `error:${node ? view(node).id : 'root'}`,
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
  /** Stable mtime per document, bumped only when its content changes (VS Code's save check). */
  private readonly versions = new DocVersions();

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
      mtime: this.track(uri, text),
      size: Buffer.byteLength(text),
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const text = await this.readText(uri);
    this.track(uri, text);
    return Buffer.from(text, 'utf8');
  }

  private track(uri: vscode.Uri, text: string): number {
    return this.versions.track(uri.path, text);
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
    const text = Buffer.from(content).toString('utf8');
    await writeDoc(this.rpc, this.target(uri), text);
    this.track(uri, text);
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
      t.draftKind === 'pr'
        ? new vscode.CodeLens(top, {
            title: '$(git-pull-request) Open Pull Request…',
            command: 'opencode.openPr',
            arguments: [`${t.owner}/${t.name}#${t.number}`, doc.uri.toString()],
          })
        : new vscode.CodeLens(top, {
            title: '$(cloud-upload) Approve & Post…',
            command: 'opencode.postDraft',
            arguments: [t.draftId, doc.uri.toString()],
          }),
      new vscode.CodeLens(top, {
        title: '$(trash) Discard draft',
        command: 'opencode.discardDraft',
        arguments: [t.draftId, doc.uri.toString()],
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
