// Codex backend: one long-lived `codex app-server` (JSON-RPC over stdio) per chat, one Codex thread per chat.
// It turns app-server notifications into the same session hooks the Claude backend uses (see ChatSession in extension.js).
const os = require('os');
const { cfg, spawnCli, onJsonLines, runCli } = require('./common');

// Our permission modes -> Codex approval reviewer, approval policy and sandbox (thread/start takes the mode string, turn/start the
// policy object). auto: a reviewer agent decides what may leave the workspace sandbox; plan (read-only): the user does.
const POLICY = {
  auto: { reviewer: 'auto_review', approval: 'on-request', mode: 'workspace-write', policy: { type: 'workspaceWrite' } },
  plan: { reviewer: 'user', approval: 'on-request', mode: 'read-only', policy: { type: 'readOnly' } },
};
const policyOf = chat => POLICY[chat.settings.permissionMode] || POLICY.auto;
const DECISIONS = { allow: 'accept', always: 'acceptForSession', deny: 'decline' };
// The chat's folder as a Codex parameter. In WSL mode our path is a Windows one, so it is left out: wsl.exe --cd already put the
// process there.
const cwdOf = chat => (cfg().get('useWsl') ? undefined : chat.cwd);
const text = s => [{ type: 'text', text: s }];

// Minimal JSON-RPC client for `codex app-server`. Handlers (replaceable through `rpc.h`):
// onNote(method, params), onRequest(msg) (a request from the server; answer it with reply()), onClose(code, errTail, startError).
class Rpc {
  constructor(cwd, handlers = {}) {
    this.h = handlers;
    this.id = 0;
    this.pending = new Map();
    this.errTail = '';
    this.gone = false;
    const p = this.p = spawnCli('codex', ['app-server'], { cwd });
    onJsonLines(p.stdout, m => this.onMessage(m));
    p.stderr.on('data', d => { this.errTail = (this.errTail + d).slice(-3000); });
    p.on('error', e => this.closed(null, e.message));
    p.on('close', code => this.closed(code));
  }

  onMessage(m) {
    if (m.method) { // a notification, or (with an id) a request from the server
      if (m.id === undefined) this.h.onNote?.(m.method, m.params || {});
      else if (this.h.onRequest) this.h.onRequest(m);
      else this.reply(m.id, undefined, 'not supported by this chat UI');
    } else if (this.pending.has(m.id)) {
      const { resolve, reject } = this.pending.get(m.id);
      this.pending.delete(m.id);
      m.error ? reject(new Error(m.error.message || 'error')) : resolve(m.result || {});
    }
  }

  closed(code, startError) {
    if (this.gone) return;
    this.gone = true;
    const why = startError ? `could not start codex: ${startError}` : `codex exited (code ${code}) ${this.errTail.trim()}`.trim();
    for (const { reject } of this.pending.values()) reject(new Error(why));
    this.pending.clear();
    this.h.onClose?.(code, this.errTail, startError);
  }

  write(obj) { this.p.stdin.write(JSON.stringify(obj) + '\n'); }
  request(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.gone) return reject(new Error('codex is not running'));
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }
  reply(id, result, error) { this.write(error ? { id, error: { code: -32601, message: error } } : { id, result }); }
  async initialize() {
    await this.request('initialize', { clientInfo: { name: 'claude-lite', version: '1' }, capabilities: {} });
    this.write({ method: 'initialized' });
  }
  close() { try { this.p.kill(); } catch { /* already gone */ } }

  // A short-lived server for one job: fn(rpc), then the process is closed.
  static async once(cwd, fn) {
    const rpc = new Rpc(cwd);
    try { await rpc.initialize(); return await fn(rpc); } finally { rpc.close(); }
  }
}

// A rate-limit window as { k, pct, resetsAt } (the shape ChatSession.rate() takes).
function windowOf(w) {
  const m = w.windowDurationMins;
  return { k: m === 300 ? '5h' : m === 10080 ? '7d' : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`, pct: w.usedPercent, resetsAt: w.resetsAt };
}

// The old and new text of one file change, for the diff view (Codex sends a unified diff, or the whole content for a new file).
function diffSides(kind, diff = '') {
  if (kind === 'add') return ['', diff];
  if (kind === 'delete') return [diff, ''];
  const o = [], n = [];
  for (const l of diff.split('\n')) {
    if (/^(@@|diff |index |--- |\+\+\+ )/.test(l)) continue;
    if (l[0] === '+') n.push(l.slice(1));
    else if (l[0] === '-') o.push(l.slice(1));
    else { o.push(l.slice(1)); n.push(l.slice(1)); }
  }
  return [o.join('\n'), n.join('\n')];
}

class CodexBackend {
  static id = 'codex';
  static label = 'Codex';
  static envRev = 0; // bumped when the compaction limit or extra prompt change (both are sent when the thread is opened)
  static get quickModel() { return (cfg().get('codexTitleModel') || '').trim(); } // titles; '' = the configured default model
  static caps = { cache: true, rewindFiles: false, bg: false, slashCommands: false };
  static CHOICES = {
    thinking: ['default'],
    permissionMode: ['auto', 'plan'],
  };
  static LABELS = { '': 'default', auto: 'auto_review', plan: 'read-only' };
  static loginArgs = ['login'];
  static models = { state: 'loading', list: [], error: '', commands: [{ name: 'compact', description: 'Compact the conversation' }] };
  // codexAutoCompactTokens, passed per thread (openThread); 0 = Codex's default.
  static hardLimit() { return Math.max(0, Math.round(Number(cfg().get('codexAutoCompactTokens')) || 0)); }
  static compactAt(window) { return Math.min(CodexBackend.hardLimit() || window, window); }

  // ---------- account and models (no thread needed) ----------

  static async loggedIn() {
    const { err, out, errOut } = await runCli('codex', ['login', 'status']);
    return err ? (/not logged in/i.test(out + errOut) ? false : null) : true;
  }

  static fetchModels() {
    return Rpc.once(os.homedir(), async rpc => {
      const [{ data = [] }, current] = await Promise.all([rpc.request('model/list'), rpc.request('config/read').catch(() => null)]);
      if (!data.length) throw new Error('Codex returned no models');
      const def = data.find(m => m.isDefault) || data[0]; // Codex's own default, used when config.toml names no model
      const model = current?.config?.model || def.model;
      const hit = data.find(m => m.model === model);
      const list = data.map(m => ({
        value: m.model, displayName: m.displayName || m.model, description: m.description,
        supportsEffort: true, supportedEffortLevels: (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort),
        defaultEffort: current?.config?.model_reasoning_effort || m.defaultReasoningEffort,
      }));
      // "default" = no model override: whatever ~/.codex/config.toml (or Codex itself) picks.
      list.unshift({ ...list.find(m => m.value === (hit || def).model), value: 'default', displayName: `Default (${hit?.displayName || model})`, description: '' });
      CodexBackend.defaultModel = model;
      return { list, commands: CodexBackend.models.commands };
    });
  }

  // One throwaway thread (ephemeral: never listed in Codex's history). kind 'btw' forks the chat's conversation, 'title' starts empty.
  // Resolves to the final agent message or throws.
  static oneShot(chat, prompt, kind, titleModel) {
    const ro = { approvalPolicy: 'never', sandbox: 'read-only' };
    return Rpc.once(chat.cwd, async rpc => {
      const { thread } = kind === 'btw'
        ? await rpc.request('thread/fork', { threadId: chat.sessionId || chat.forkFrom, lastTurnId: chat.sessionId ? null : chat.resumeAt || null, cwd: cwdOf(chat), ephemeral: true, excludeTurns: true, ...ro })
        : await rpc.request('thread/start', { cwd: cwdOf(chat), ephemeral: true, model: titleModel || null, ...ro });
      return new Promise((resolve, reject) => {
        let reply = '', lastError;
        const timer = setTimeout(() => reject(new Error('timed out after 180s')), 180_000);
        const end = (err, res) => { clearTimeout(timer); err ? reject(err) : resolve(res); };
        rpc.h.onClose = (code, tail, startError) => end(new Error(startError || `codex exited (code ${code}) ${tail.trim()}`.trim()));
        rpc.h.onNote = (method, p) => {
          if (method === 'item/completed' && p.item?.type === 'agentMessage') reply = p.item.text;
          else if (method === 'error') lastError = p.error?.message;
          else if (method === 'turn/completed') p.turn.status === 'completed' ? end(null, reply) : end(new Error(p.turn.error?.message || lastError || p.turn.status));
        };
        rpc.request('turn/start', { threadId: thread.id, input: text(prompt), approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } }).catch(end);
      });
    });
  }

  // ---------- the app-server process and its thread ----------

  constructor(session) {
    this.s = session;
    this.reqs = new Map(); // request id -> the server's approval request
    this.items = new Map(); // item id -> item, for items whose tool block is open
    this.agents = new Map(); // subagent thread id -> its task, for the status line
    this.threadId = null;
    this.turnId = null;
  }

  start() {
    const s = this.s;
    this.rpc = new Rpc(s.chat.cwd, { onNote: (m, p) => this.onNote(m, p), onRequest: m => this.onRequest(m), onClose: (code, tail, err) => s.onExit(this, code, tail, err) });
    this.ready = (async () => {
      await this.rpc.initialize();
      await this.openThread();
      this.rpc.request('account/rateLimits/read').then(r => this.rate(r.rateLimits), () => { /* usage is optional */ });
    })();
    this.ready.catch(e => s.fail(this, e.message));
  }

  kill() { this.rpc.close(); }

  // The chat's thread: resumed, forked from the thread/turn it was forked or rewound from, or new.
  async openThread() {
    const c = this.s.chat, st = c.settings, p = policyOf(c);
    const approvalsReviewer = p.reviewer;
    const extra = (cfg().get('extraPrompt') || '').trim(), limit = CodexBackend.hardLimit();
    const opts = {
      approvalsReviewer,
      ...(extra ? { developerInstructions: extra } : {}),
      ...(limit ? { config: { model_auto_compact_token_limit: limit } } : {}),
    };
    const r = c.sessionId ? await this.rpc.request('thread/resume', { threadId: c.sessionId, excludeTurns: true, ...opts })
      : c.forkFrom ? await this.rpc.request('thread/fork', { threadId: c.forkFrom, lastTurnId: c.resumeAt || null, cwd: cwdOf(c), excludeTurns: true, ...opts })
      : await this.rpc.request('thread/start', { cwd: cwdOf(c), model: st.model || null, approvalPolicy: p.approval, sandbox: p.mode, ...opts });
    this.threadId = r.thread.id;
    // no plan check of our own: if Codex does not grant the reviewer (account or policy), say so; approvals then come to the user
    if (p.reviewer === 'auto_review' && r.approvalsReviewer && r.approvalsReviewer !== p.reviewer) this.s.note('auto_review is not available for this account: approvals are asked here');
    this.s.onInit(this.threadId);
  }

  // One user turn; the chat's current settings apply to it (and to the following turns).
  send(prompt) {
    const c = this.s.chat, st = c.settings, p = policyOf(c);
    this.sent = { at: Date.now(), model: st.model || '' };
    // Omitting model or effort keeps the previous turn's override, so "default" is sent as what it stands for.
    const model = this.activeModel = st.model || CodexBackend.defaultModel || null;
    const listed = CodexBackend.models.list.find(m => m.value === (st.model || 'default'));
    const effort = st.effort || (listed?.supportedEffortLevels.includes(listed.defaultEffort) ? listed.defaultEffort : null);
    this.ready.then(() => this.rpc.request('turn/start', {
      threadId: this.threadId, input: text(prompt), model, effort, approvalPolicy: p.approval, sandboxPolicy: p.policy, approvalsReviewer: p.reviewer,
    })).then(r => { this.turnId = r.turn?.id || this.turnId; }, e => this.s.result({ failed: true, label: 'error', error: e.message }));
  }

  compact() { this.ready.then(() => this.rpc.request('thread/compact/start', { threadId: this.threadId })).catch(e => this.s.result({ failed: true, label: 'error', error: e.message })); }
  nudge(prompt) { this.rpc.request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: text(prompt) }).catch(() => { /* turn just ended: the nudge is moot */ }); }
  interrupt() { if (this.turnId) this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }).catch(() => { /* the session kills the process if the turn does not stop */ }); }
  requestContext() { /* usage arrives as thread/tokenUsage/updated */ }
  apply(key, value) { this.s.settingReply(key, value, ''); } // settings travel with every turn/start: nothing to send

  answer(id, decision) {
    const r = this.reqs.get(id);
    if (!r) return;
    this.reqs.delete(id);
    this.rpc.reply(r.id, { decision: DECISIONS[decision] });
  }

  // ---------- server requests: command / file-change approvals become permission cards ----------

  onRequest(m) {
    const p = m.params || {}, id = String(m.id);
    if (m.method === 'item/commandExecution/requestApproval' || m.method === 'item/fileChange/requestApproval') {
      this.reqs.set(id, m);
      const cmd = m.method.includes('command'), item = this.items.get(p.itemId);
      this.s.ask({
        id, name: cmd ? 'Bash' : 'Edit',
        input: cmd ? { command: p.commandActions?.[0]?.command || p.command || '' } : { file_path: item?.changes?.[0]?.path || p.grantRoot || p.reason || 'file change' },
        canAlways: !p.availableDecisions || p.availableDecisions.includes('acceptForSession'),
      });
    } else this.rpc.reply(m.id, undefined, 'not supported by this chat UI'); // user-input, MCP elicitation, extra permissions
  }

  // ---------- notifications -> session hooks ----------

  onNote(method, p) {
    const s = this.s;
    // subagent threads report on the same connection; their turns and messages are not the chat's
    if (this.threadId && p.threadId && p.threadId !== this.threadId) return this.onSubagent(method, p);
    switch (method) {
      case 'turn/started':
        this.turnId = p.turn.id;
        s.turnBegin();
        s.waitingForModel();
        break;
      case 'turn/completed': {
        const t = p.turn;
        s.chat.lastUuid = t.id; // the fork point for /fork and /rewind
        this.reqs.clear();
        s.result({ interrupted: t.status === 'interrupted', failed: t.status === 'failed', label: t.status, error: t.error?.message || this.lastError || 'error', ms: t.durationMs || 0 });
        this.lastError = '';
        break;
      }
      case 'item/started': this.onItem(p.item, false); break;
      case 'item/completed': this.onItem(p.item, true); break;
      case 'item/autoApprovalReview/started': s.status('Reviewing an approval...'); break;
      case 'item/agentMessage/delta': s.textDelta(p.delta); break;
      case 'thread/tokenUsage/updated': {
        const u = p.tokenUsage;
        if (u?.modelContextWindow) s.usage({ used: u.last.totalTokens, window: u.modelContextWindow });
        this.noteCache();
        break;
      }
      case 'account/rateLimits/updated': this.rate(p.rateLimits); break;
      case 'error':
        this.lastError = p.error?.message;
        if (p.willRetry) s.status(`Error: ${this.lastError} - retrying`);
        break;
      case 'serverRequest/resolved': this.reqs.delete(String(p.requestId)); s.askGone(String(p.requestId)); break;
    }
  }

  // Status line only, like Claude subagents. Their items are kept so that an approval card can name the file.
  onSubagent(method, p) {
    if (method === 'serverRequest/resolved') { this.reqs.delete(String(p.requestId)); this.s.askGone(String(p.requestId)); }
    const i = p.item;
    if (method !== 'item/started' || i.type === 'userMessage') return;
    this.items.set(i.id, i);
    const tool = i.type === 'commandExecution' ? { name: 'Bash', input: { command: i.commandActions?.[0]?.command || i.command } }
      : i.type === 'fileChange' ? { name: 'Edit', input: { file_path: i.changes?.[0]?.path } }
      : i.type === 'mcpToolCall' ? { name: `${i.server}.${i.tool}`, input: i.arguments || {} }
      : i.type === 'webSearch' ? { name: 'WebSearch', input: { query: i.query } } : undefined;
    this.s.subagent(p.threadId, tool, this.agents.get(p.threadId));
  }

  // Prompt cache: Codex reports no lifetime and offers no way to choose one, so the countdown assumes claudeLite.codexCacheTtl,
  // from when the request was sent. Without `sent` the usage is not from a request of ours (e.g. replayed on resume).
  noteCache() {
    if (!this.sent) return;
    this.s.cache(this.sent.model, cfg().get('codexCacheTtl') === '12h' ? 12 * 3600e3 : 1800e3, this.sent.at);
    this.sent = null;
  }

  rate(r) { if (r) this.s.rate([r.primary, r.secondary].filter(Boolean).map(windowOf)); }

  // Items map onto the same tool blocks the Claude backend produces (Bash / Edit / Write / ...).
  onItem(item, done) {
    const s = this.s, id = item.id;
    if (done && !this.items.has(id) && ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(item.type)) this.onItem(item, false); // seen only when finished
    this.items.set(id, item);
    // a finished tool call: its output goes out with the next request right away
    if (done && ['commandExecution', 'fileChange', 'mcpToolCall'].includes(item.type) && this.turnId) this.sent = { at: Date.now(), model: this.s.chat.settings.model || '' };
    switch (item.type) {
      case 'agentMessage': if (done) s.textDone(item.text); else s.textStart(); break;
      case 'reasoning': if (!done) s.status('Thinking...'); break;
      case 'contextCompaction': if (done) s.compacted({}); break;
      case 'commandExecution':
        if (!done) { s.toolStart({ id, name: 'Bash', input: { command: item.commandActions?.[0]?.command || item.command } }); break; }
        s.toolDone(id, `${item.aggregatedOutput || ''}${item.exitCode ? `\n(exit code ${item.exitCode})` : ''}`.trim(), item.status === 'failed' || item.status === 'declined' || item.exitCode > 0);
        break;
      case 'fileChange':
        (item.changes || []).forEach((c, i) => {
          const [old, now] = diffSides(c.kind?.type, c.diff);
          if (!done) s.toolStart({ id: `${id}:${i}`, name: { add: 'Write', delete: 'Delete' }[c.kind?.type] || 'Edit', input: { file_path: c.path, old_string: old, new_string: now } });
          else s.toolDone(`${id}:${i}`, item.status, item.status !== 'completed');
        });
        break;
      case 'collabAgentToolCall': { // spawning shows as an Agent tool block; the other calls (wait, ...) only as status
        if (item.tool !== 'spawnAgent') { if (!done) s.status('Waiting for subagents...'); break; }
        const task = String(item.prompt || 'subagent').split('\n')[0].slice(0, 60);
        if (!done) { s.toolStart({ id, name: 'Agent', input: { description: task, prompt: item.prompt } }); break; }
        for (const t of item.receiverThreadIds || []) this.agents.set(t, task);
        s.toolDone(id, `Subagent started${item.model ? ` (${s.modelName(item.model)})` : ''}`, item.status !== 'completed');
        break;
      }
      case 'subAgentActivity': { // how newer models report spawning (kind 'started'; 'completed' needs no block)
        if (item.kind !== 'started') break;
        const task = String(item.agentPath || '').split('/').pop() || 'subagent';
        this.agents.set(item.agentThreadId, task);
        if (!done) s.toolStart({ id, name: 'Agent', input: { description: task } });
        else s.toolDone(id, `Subagent started${item.model ? ` (${s.modelName(item.model)})` : ''}`, false);
        break;
      }
      case 'mcpToolCall':
        if (!done) s.toolStart({ id, name: `${item.server}.${item.tool}`, input: item.arguments || {} });
        else s.toolDone(id, JSON.stringify(item.result ?? item.error ?? item.status), item.status === 'failed');
        break;
      case 'webSearch':
        if (!done) s.toolStart({ id, name: 'WebSearch', input: { query: item.query } });
        else s.toolDone(id, '', false);
        break;
    }
  }
}

module.exports = { CodexBackend };
