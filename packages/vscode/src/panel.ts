import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Rpc } from './docs.js';
import type { WireItem, WireRepo } from './model.js';
import {
  parsePanelMessage,
  renderPanelHtml,
  type PanelData,
  type PanelImplementation,
  type PanelMessage,
} from './panel-html.js';

export interface PanelTarget {
  repo: WireRepo;
  item: WireItem;
}

const NAVIGATION = new Set<PanelMessage['cmd']>([
  'openUrl',
  'openOnGitHub',
  'openPlan',
  'editDraft',
  'showImplementation',
]);

interface Open {
  panel: vscode.WebviewPanel;
  target: PanelTarget;
}

/** One detail panel per item, re-rendered whenever the daemon reports a change to it. */
export class ItemPanels implements vscode.Disposable {
  private readonly open = new Map<number, Open>();

  constructor(
    private readonly rpc: Rpc,
    private readonly onMessage: (target: PanelTarget, msg: PanelMessage) => Promise<void>,
    private readonly log: (line: string) => void,
  ) {}

  async show(target: PanelTarget): Promise<void> {
    const existing = this.open.get(target.item.id);
    if (existing) {
      existing.panel.reveal();
      return this.render(existing);
    }
    const panel = vscode.window.createWebviewPanel(
      'opencode.item',
      `#${target.item.number} ${target.item.title}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, enableFindWidget: true, localResourceRoots: [] },
    );
    const entry: Open = { panel, target };
    this.open.set(target.item.id, entry);
    panel.onDidDispose(() => this.open.delete(target.item.id));
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) void this.render(entry);
    });
    panel.webview.onDidReceiveMessage(async (raw: unknown) => {
      const msg = parsePanelMessage(raw);
      if (!msg) return this.log(`panel: ignored message ${JSON.stringify(raw)?.slice(0, 200)}`);
      try {
        await this.onMessage(entry.target, msg);
      } finally {
        // Navigation leaves the item unchanged; re-rendering would only reset the scroll position.
        if (!NAVIGATION.has(msg.cmd)) void this.render(entry);
      }
    });
    await this.render(entry);
  }

  /** Re-render one item's panel (on `item.changed`), or all of them. */
  refresh(itemId?: number): void {
    for (const [id, entry] of this.open) {
      if (itemId === undefined || id === itemId) void this.render(entry);
    }
  }

  /** Close the panel of a deleted item. */
  close(itemId: number): void {
    this.open.get(itemId)?.panel.dispose();
  }

  private async render(entry: Open): Promise<void> {
    if (!entry.panel.visible) return; // re-rendered when it becomes visible again
    try {
      const id = entry.target.item.id;
      const [got, implementation] = await Promise.all([
        this.rpc<Omit<PanelData, 'implementation'>>('items.get', { id }),
        this.rpc<PanelImplementation | null>('implement.get', { itemId: id }).catch(() => null),
      ]);
      entry.target = { repo: got.repo, item: got.item };
      entry.panel.title = `#${got.item.number} ${got.item.title}`;
      entry.panel.webview.html = renderPanelHtml(
        { ...got, implementation },
        { nonce: randomBytes(16).toString('base64'), cspSource: entry.panel.webview.cspSource },
      );
    } catch (err) {
      this.log(`panel: ${err instanceof Error ? err.message : String(err)}`);
      entry.panel.webview.html = `<!DOCTYPE html><html><body style="font-family: var(--vscode-font-family); padding: 20px">
<p>openCODE couldn't load this item: ${String(err instanceof Error ? err.message : err).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</p></body></html>`;
    }
  }

  dispose(): void {
    for (const { panel } of this.open.values()) panel.dispose();
    this.open.clear();
  }
}
