import * as vscode from 'vscode';
import { sessionOptions, syncTiming, viewOptions } from '../config';
import { JiraError } from '../jira/client';
import { fingerprint, GraphCache } from '../jira/cache';
import { GraphSession, SessionSnapshot, SyncResult } from '../jira/graphSession';
import { SyncScheduler } from '../sync/scheduler';
import { IssueSource, IssueTransition, SprintOption } from '../jira/types';
import { toMermaid } from '../mermaid';
import { log } from '../log';
import { GraphModel, GraphSource, HostMessage, WebviewMessage } from '../shared/model';

export interface PanelContext {
  extensionUri: vscode.Uri;
  /** Resolves the issue source for a graph; undefined when Jira is not configured. */
  resolveSource(source: GraphSource): Promise<IssueSource | undefined>;
  /** Disk cache, or undefined when disabled (jiraGraph.cache.enabled). */
  cache(): GraphCache | undefined;
}

interface PersistedState {
  source?: GraphSource;
}

/** One graph = one editor-area webview panel. */
export class GraphPanel {
  static readonly viewType = 'jiraGraph.graph';

  private static readonly panels = new Set<GraphPanel>();
  private static _active: GraphPanel | undefined;
  private static readonly activeEmitter = new vscode.EventEmitter<GraphPanel | undefined>();
  private static readonly modelEmitter = new vscode.EventEmitter<GraphPanel>();
  private static readonly selectEmitter = new vscode.EventEmitter<{ panel: GraphPanel; key: string | undefined }>();

  static readonly onDidChangeActive = GraphPanel.activeEmitter.event;
  static readonly onDidChangeModel = GraphPanel.modelEmitter.event;
  static readonly onDidSelect = GraphPanel.selectEmitter.event;

  static get active(): GraphPanel | undefined {
    return GraphPanel._active;
  }

  model: GraphModel | undefined;
  private session: GraphSession | undefined;
  private abort: AbortController | undefined;
  private ready = false;
  private pending: HostMessage[] = [];
  private readonly disposables: vscode.Disposable[] = [];
  private scheduler: SyncScheduler | undefined;
  private busy = false;
  private lastSyncAt: number | undefined;
  private syncErrors = 0;
  private syncBlockedUntil = 0;
  private syncError: string | undefined;

  static async open(ctx: PanelContext, source: GraphSource): Promise<GraphPanel | undefined> {
    const issues = await ctx.resolveSource(source);
    if (!issues) return undefined;
    const panel = vscode.window.createWebviewPanel(GraphPanel.viewType, 'Jira Graph', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist'), vscode.Uri.joinPath(ctx.extensionUri, 'media')],
    });
    const p = new GraphPanel(panel, ctx, source, issues);
    void p.start();
    return p;
  }

  static async revive(webview: vscode.WebviewPanel, ctx: PanelContext, state: PersistedState | undefined): Promise<void> {
    const source = state?.source ?? { kind: 'demo' };
    const issues = await ctx.resolveSource(source);
    if (!issues) {
      webview.dispose();
      return;
    }
    const p = new GraphPanel(webview, ctx, source, issues);
    void p.start();
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly ctx: PanelContext,
    readonly source: GraphSource,
    issues: IssueSource,
  ) {
    this.session = new GraphSession(issues, source, sessionOptions());
    panel.title = this.session.title;
    panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'graph-tab.svg');
    panel.webview.options = { ...panel.webview.options, enableScripts: true };
    panel.webview.html = this.html(panel.webview);

    GraphPanel.panels.add(this);
    this.setActive();

    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.onDidChangeViewState((e) => e.webviewPanel.active && this.setActive()),
      panel.webview.onDidReceiveMessage((m: WebviewMessage) => this.onMessage(m)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('jiraGraph.issueTypeStyles') || e.affectsConfiguration('jiraGraph.layout') || e.affectsConfiguration('jiraGraph.hoverCard') || e.affectsConfiguration('jiraGraph.statusStages')) {
          if (this.model) this.post({ type: 'graph', model: this.model, options: viewOptions(), reason: 'update' });
        }
        if (e.affectsConfiguration('jiraGraph.sync')) this.applySyncSettings();
        if (e.affectsConfiguration('jiraGraph.maxIssues')) this.session?.setLimit(sessionOptions().maxIssues);
      }),
      vscode.window.onDidChangeWindowState((w) => this.scheduler?.setFocused(w.focused)),
      panel.onDidChangeViewState((e) => this.scheduler?.setVisible(e.webviewPanel.visible)),
    );
    this.startSync();
  }

  // ── Live sync ────────────────────────────────────────────────────────────────
  private startSync() {
    const t = syncTiming();
    this.scheduler = new SyncScheduler(t, {
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
      run: () => this.syncOnce(),
      onPhase: (phase, nextRunAt) => this.postSyncState(phase, nextRunAt),
    });
    this.scheduler.setEnabled(t.enabled);
    this.scheduler.setFocused(vscode.window.state.focused);
    this.scheduler.setVisible(this.panel.visible);
  }

  private applySyncSettings() {
    const t = syncTiming();
    this.scheduler?.setTiming(t);
    this.scheduler?.setEnabled(t.enabled);
    this.session?.setSyncOptions(sessionOptions());
  }

  private postSyncState(phase: 'paused' | 'idle' | 'cooldown', nextRunAt?: number) {
    const enabled = syncTiming().enabled;
    this.post({
      type: 'syncState',
      phase: enabled ? phase : 'off',
      lastSyncAt: this.lastSyncAt,
      nextRunAt,
      syncing: this.busy,
      error: this.syncError,
    });
  }

  /** Force a sync soon (e.g. from the Sync Now command). Presence of every issue is re-checked too. */
  syncNow() {
    this.forcePresence = true;
    this.scheduler?.now();
  }
  private forcePresence = false;

  private async syncOnce() {
    if (!this.model || this.busy || Date.now() < this.syncBlockedUntil) return;
    this.busy = true;
    this.postSyncState(this.scheduler!.phase);
    const before = this.model;
    try {
      const r: SyncResult = await this.session!.sync({ forcePresence: this.forcePresence });
      this.forcePresence = false;
      this.syncErrors = 0;
      this.syncError = undefined;
      this.lastSyncAt = Date.now();
      log.debug(`sync: ${r.changed.length} changed, ${r.added.length} added, ${r.removed.length} removed, ${r.renamed.length} renamed`);
      if (r.changed.length || r.added.length || r.removed.length || r.renamed.length) {
        this.model = this.session!.toModel();
        const diff = { changed: r.changed, added: r.added, removed: r.removed, renamed: r.renamed };
        this.post({ type: 'graph', model: this.model, options: viewOptions(), reason: 'sync', diff });
        GraphPanel.modelEmitter.fire(this);
        this.scheduleSave(true);
      } else if (before === this.model) {
        this.scheduleSave(false); // only the cursor moved
      }
    } catch (e) {
      this.syncErrors++;
      this.syncError = (e as Error).message;
      log.warn(`sync failed (${this.syncErrors} in a row): ${this.syncError}`);
      if (e instanceof JiraError && e.status === 401) {
        this.scheduler?.setEnabled(false);
        this.syncError = 'Jira rejected the credentials — sync stopped. Reconnect to resume.';
      } else {
        // Exponential back-off: 10s, 20s, 40s … capped at 5 minutes.
        this.syncBlockedUntil = Date.now() + Math.min(300_000, 10_000 * 2 ** (this.syncErrors - 1));
      }
    } finally {
      this.busy = false;
      this.postSyncState(this.scheduler!.phase, this.scheduler!.nextRunAt());
    }
  }

  private setActive() {
    if (GraphPanel._active === this) return;
    GraphPanel._active = this;
    GraphPanel.activeEmitter.fire(this);
  }

  private dispose() {
    this.abort?.abort();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      void this.saveNow();
    }
    this.scheduler?.dispose();
    GraphPanel.panels.delete(this);
    if (GraphPanel._active === this) {
      GraphPanel._active = [...GraphPanel.panels].pop();
      GraphPanel.activeEmitter.fire(GraphPanel._active);
    }
    this.disposables.forEach((d) => d.dispose());
  }

  private post(msg: HostMessage) {
    if (this.ready) void this.panel.webview.postMessage(msg);
    else this.pending.push(msg);
  }

  reveal() {
    this.panel.reveal();
  }

  focus(key: string) {
    this.panel.reveal(undefined, true);
    this.post({ type: 'focus', key });
  }

  /** Full load from Jira (the Reload button); the cache is refreshed afterwards. */
  reload(): Promise<void> {
    return this.run((progress, signal) => this.session!.load(progress, signal), 'init');
  }

  /** Open: from the disk cache when a usable snapshot exists (instant), then catch up; otherwise a full load. */
  async start(): Promise<void> {
    if (await this.openFromCache()) return;
    await this.reload();
  }

  // ── Disk cache ────────────────────────────────────────────────────────────
  private saveTimer: NodeJS.Timeout | undefined;
  private lastSavedAt = 0;

  private cacheId(): { cache: GraphCache; key: string; fp: string } | undefined {
    const cache = this.ctx.cache();
    const id = this.session?.cacheKey();
    return cache && id ? { cache, key: id.key, fp: fingerprint(id.fingerprint) } : undefined;
  }

  private async openFromCache(): Promise<boolean> {
    const id = this.cacheId();
    if (!id) return false;
    const hit = await id.cache.load<SessionSnapshot>(id.key, id.fp);
    if (!hit) {
      log.debug('cache: miss, loading cold');
      return false;
    }
    try {
      await this.session!.restore(hit.data);
      this.model = this.session!.toModel();
    } catch (e) {
      log.warn(`cache: unusable snapshot dropped: ${(e as Error).message}`);
      await id.cache.delete(id.key); // unusable snapshot: forget it, load cold
      return false;
    }
    log.info(`cache: opened ${this.model.issues.length} issues saved ${Math.round((Date.now() - hit.savedAt) / 60_000)} min ago`);
    this.lastSavedAt = hit.savedAt;
    this.lastSyncAt = hit.savedAt;
    this.post({ type: 'graph', model: this.model, options: viewOptions(), reason: 'init', cachedAt: hit.savedAt });
    GraphPanel.modelEmitter.fire(this);
    // Catch up now: delta from the saved cursor plus the deletion / move check.
    this.forcePresence = true;
    void this.syncOnce();
    return true;
  }

  /** Debounced snapshot write. `soon` for real changes; otherwise at most every 10 minutes (cursor only). */
  private scheduleSave(soon: boolean) {
    if (!this.cacheId() || !this.model) return;
    if (!soon && Date.now() - this.lastSavedAt < 10 * 60_000) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.saveNow(), soon ? 1500 : 0);
  }

  private async saveNow() {
    this.saveTimer = undefined;
    const id = this.cacheId();
    if (!id || !this.session) return;
    try {
      await id.cache.save(id.key, id.fp, this.session.snapshot());
      this.lastSavedAt = Date.now();
    } catch (e) {
      log.warn(`cache: save failed: ${(e as Error).message}`); // disk full / read-only: the cache is optional
    }
  }

  expand(keys: string[]): Promise<void> {
    return this.run((progress, signal) => this.session!.expand(keys, progress, signal), 'update');
  }

  private async run(job: (progress: (m: string) => void, signal: AbortSignal) => Promise<void>, reason: 'init' | 'update') {
    this.abort?.abort();
    const abort = (this.abort = new AbortController());
    this.busy = true;
    const started = Date.now();
    try {
      await job((message) => this.post({ type: 'loading', message }), abort.signal);
      if (abort.signal.aborted) return;
      this.model = this.session!.toModel();
      log.info(`${reason}: ${this.model.issues.length} issues, ${this.model.links.length} links in ${Date.now() - started} ms`);
      this.post({ type: 'graph', model: this.model, options: viewOptions(), reason });
      GraphPanel.modelEmitter.fire(this);
      this.lastSyncAt = Date.now();
      this.scheduleSave(true);
    } catch (e) {
      if (abort.signal.aborted) return;
      const msg = (e as Error).message;
      log.error(`${reason} failed: ${msg}`);
      if (!(e instanceof JiraError)) log.error(e as Error); // a bug, not a Jira answer: keep the stack
      this.post({ type: 'error', message: msg });
      if (e instanceof JiraError && e.status === 401) {
        const pick = await vscode.window.showErrorMessage('Jira rejected the credentials.', 'Reconnect');
        if (pick) void vscode.commands.executeCommand('jiraGraph.configure');
      }
    } finally {
      if (this.abort === abort) this.busy = false;
    }
  }

  private async onMessage(m: WebviewMessage) {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        this.pending.splice(0).forEach((p) => this.post(p));
        this.postSyncState(this.scheduler?.phase ?? 'paused', this.scheduler?.nextRunAt());
        break;
      case 'activity':
        this.scheduler?.activity();
        break;
      case 'syncNow':
        this.syncNow();
        break;
      case 'setScope':
        await this.run((progress, signal) => this.session!.setScope(m.scope, progress, signal), 'update');
        break;
      case 'loadMore':
        await this.run((progress, signal) => this.session!.loadMore(m.parent, progress, signal), 'update');
        break;
      case 'raiseLimit': {
        const to = Math.max(10, Math.min(2000, Math.round(m.to)));
        const target = vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        await vscode.workspace.getConfiguration('jiraGraph').update('maxIssues', to, target);
        this.session?.setLimit(to);
        await this.reload();
        break;
      }
      case 'changeStatus':
        await this.changeStatus(m.key);
        break;
      case 'changeSprint':
        await this.changeSprint(m.key);
        break;
      case 'describe':
        await this.describe(m.key, m.reqId);
        break;
      case 'openUrl':
        // Only web links from rendered descriptions; never file:, command: or javascript: URIs.
        if (/^https?:\/\//i.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
      case 'openIssue':
        void vscode.commands.executeCommand('jiraGraph.openInBrowser', m.key);
        break;
      case 'expand':
        await this.expand(m.keys);
        break;
      case 'graphFrom': {
        const demo = this.source.kind === 'demo' || (this.source.kind === 'keys' && !!this.source.demo);
        await GraphPanel.open(this.ctx, { kind: 'keys', keys: [m.key], demo });
        break;
      }
      case 'refresh':
        await this.reload();
        break;
      case 'select':
        GraphPanel.selectEmitter.fire({ panel: this, key: m.key });
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage(`$(copy) Copied ${m.text}`, 2500);
        break;
      case 'copyMermaid':
        this.copyMermaid();
        break;
      case 'exportSvg': {
        const uri = await vscode.window.showSaveDialog({
          filters: { SVG: ['svg'] },
          defaultUri: vscode.Uri.file(`${this.panel.title.replace(/[^\w.-]+/g, '_').slice(0, 60)}.svg`),
        });
        if (uri) {
          await vscode.workspace.fs.writeFile(uri, Buffer.from(m.svg, 'utf8'));
          vscode.window.showInformationMessage(`Graph exported to ${uri.fsPath}`);
        }
        break;
      }
    }
  }

  // ── Edits ─────────────────────────────────────────────────────────────────
  private issue(key: string) {
    return this.model?.issues.find((i) => i.key === key && i.loaded);
  }

  /** Pick one of the issue's transitions and apply it. */
  async changeStatus(key: string) {
    const src = this.session?.issues;
    const issue = this.issue(key);
    if (!src?.transitions || !src.transition || !issue) return;
    let list: IssueTransition[];
    try {
      list = await this.progress(`Loading transitions for ${key}…`, () => src.transitions!(key));
    } catch (e) {
      return this.editFailed(key, e);
    }
    if (!list.length) {
      vscode.window.showInformationMessage(`${key} has no transitions you can make from “${issue.status}”.`);
      return;
    }
    const icon: Record<string, string> = { new: '$(circle-large-outline)', indeterminate: '$(circle-large-filled)', done: '$(pass-filled)' };
    const pick = await vscode.window.showQuickPick(
      list.map((t) => ({
        label: `${icon[t.to.category] ?? icon.new} ${t.name}`,
        description: t.name.toLowerCase() === t.to.name.toLowerCase() ? undefined : `→ ${t.to.name}`,
        t,
      })),
      { title: `${key}: ${issue.summary}`, placeHolder: `Status: ${issue.status} — move to…` },
    );
    if (!pick) return;
    await this.edit(key, `${key} → ${pick.t.to.name}`, () => src.transition!(key, pick.t.id));
  }

  /** Pick an active or future sprint (or the backlog) and move the issue there. */
  async changeSprint(key: string) {
    const src = this.session?.issues;
    const issue = this.issue(key);
    if (!src?.sprints || !src.moveToSprint || !issue) return;
    if (issue.isSubtask) {
      vscode.window.showInformationMessage(`${key} is a sub-task: it follows the sprint of its parent${issue.parentKey ? ` ${issue.parentKey}` : ''}.`);
      return;
    }
    let list: SprintOption[];
    try {
      list = await this.progress(`Loading sprints for ${key}…`, () => src.sprints!(key));
    } catch (e) {
      return this.editFailed(key, e);
    }
    const current = issue.sprints?.find((s) => s.state !== 'closed')?.name;
    const boards = new Set(list.map((s) => s.board)).size;
    type Item = vscode.QuickPickItem & { sprint?: SprintOption; backlog?: boolean };
    const items: Item[] = [...list]
      .sort((a, b) => (a.state === b.state ? 0 : a.state === 'active' ? -1 : 1))
      .map((sp) => ({
        label: `${sp.state === 'active' ? '$(play-circle)' : '$(calendar)'} ${sp.name}`,
        description: [sp.state, sp.name === current ? 'current' : ''].filter(Boolean).join(' · '),
        detail: boards > 1 ? sp.board : undefined,
        sprint: sp,
      }));
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: '$(archive) Backlog', description: current ? 'remove from the sprint' : 'current', backlog: true });
    const pick = await vscode.window.showQuickPick(items, {
      title: `${key}: ${issue.summary}`,
      placeHolder: `${current ? `Sprint: ${current}` : 'In the backlog'} — move to…${list.length ? '' : ' (no active or future sprints found on the project boards)'}`,
    });
    if (!pick || (pick.backlog ? !current : pick.sprint?.name === current)) return;
    const target = pick.sprint;
    await this.edit(key, `${key} → ${target ? target.name : 'Backlog'}`, () => src.moveToSprint!(key, target?.id));
  }

  private progress<T>(title: string, task: () => Promise<T>): Promise<T> {
    return Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, task));
  }

  /** Write to Jira, then re-read the issue and redraw it in place. */
  private async edit(key: string, done: string, write: () => Promise<void>) {
    try {
      await this.progress(`Jira: ${done}…`, write);
    } catch (e) {
      return this.editFailed(key, e);
    }
    this.scheduler?.activity();
    try {
      const changed = await this.progress(`Jira: refreshing ${key}…`, () => this.session!.refresh([key]));
      if (!changed.length) return;
      this.model = this.session!.toModel();
      this.post({ type: 'graph', model: this.model, options: viewOptions(), reason: 'sync', diff: { changed, added: [], removed: [], renamed: [] }, note: done });
      GraphPanel.modelEmitter.fire(this);
      this.scheduleSave(true);
    } catch {
      this.syncNow(); // the write went through; the next sync picks it up
    }
  }

  private async editFailed(key: string, e: unknown) {
    const pick = await vscode.window.showErrorMessage(`Could not update ${key}: ${(e as Error).message}`, 'Open in Jira');
    if (pick) void vscode.commands.executeCommand('jiraGraph.openInBrowser', key);
  }

  /** Descriptions are fetched on demand and cached until the issue's `updated` changes. */
  private readonly descriptions = new Map<string, { updated?: string; html: string }>();
  /** Latest request per key: a slower, older response must not overwrite a newer one. */
  private readonly describeSeq = new Map<string, number>();

  private async describe(key: string, reqId: number) {
    this.describeSeq.set(key, reqId);
    const issue = this.model?.issues.find((i) => i.key === key);
    const cached = this.descriptions.get(key);
    if (cached && (!issue?.updated || cached.updated === issue.updated)) {
      this.post({ type: 'description', key, reqId, html: cached.html, updated: cached.updated });
      return;
    }
    const src = this.session?.issues;
    if (!src?.describe) {
      this.post({ type: 'description', key, reqId, html: '' });
      return;
    }
    try {
      const d = await src.describe(key);
      if (this.describeSeq.get(key) !== reqId) return; // superseded while in flight
      const prev = this.descriptions.get(key);
      if (!prev || !prev.updated || !d.updated || Date.parse(d.updated) >= Date.parse(prev.updated)) this.descriptions.set(key, d);
      this.post({ type: 'description', key, reqId, html: d.html, updated: d.updated });
    } catch (e) {
      if (this.describeSeq.get(key) !== reqId) return;
      this.post({ type: 'description', key, reqId, error: (e as Error).message });
    }
  }

  copyMermaid() {
    if (!this.model) return;
    void vscode.env.clipboard.writeText(toMermaid(this.model));
    vscode.window.showInformationMessage('Mermaid diagram copied to clipboard.');
  }

  private html(webview: vscode.Webview): string {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const asset = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', f));
    const state: PersistedState = { source: this.source };
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Jira Graph</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}">window.__JIRA_GRAPH_STATE__ = ${JSON.stringify(state)};</script>
  <script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
  }
}
