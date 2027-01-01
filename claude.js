// Claude backend: one long-lived `claude -p --input-format stream-json` process per chat.
// It turns the CLI's stream-json events into the session hooks documented in extension.js (ChatSession) and back.
const crypto = require('crypto');
const os = require('os');
const { cfg, spawnCli, onJsonLines, runCli } = require('./common');

const STREAM_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];

// The per-chat settings that change on the running process: the control request that applies a value
// (start() passes the same values as flags/env). The CLI uses a change from the next API request on, never the one in flight.
const LIVE = {
  model: v => ({ subtype: 'set_model', model: v || undefined }),
  effort: v => ({ subtype: 'apply_flag_settings', settings: { effortLevel: v || null } }),
  thinking: v => ({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: v === 'off' ? 0 : /^\d+$/.test(v) ? Number(v) : null }),
  permissionMode: v => ({ subtype: 'set_permission_mode', mode: v }),
};

const resultText = c => typeof c === 'string' ? c
  : Array.isArray(c) ? c.map(x => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n') : '';

// Context size from a message's usage block (an estimate while streaming; the exact figure comes from get_context_usage).
const usedTokens = u => (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
// Claude Code auto-compacts this far below CLAUDE_CODE_AUTO_COMPACT_WINDOW, which it does not accept under 100k (measured on 2.x).
const COMPACT_RESERVE = 33_000, MIN_COMPACT = 100_000 - COMPACT_RESERVE;

// Where a chat's conversation continues from: its own session, or (before its first turn) the session it was
// forked/rewound from, up to resumeAt. null = new conversation. fork=true never writes to an existing session.
function resumeArgs(chat, fork = false) {
  if (chat.sessionId) return ['--resume', chat.sessionId, ...(fork ? ['--fork-session'] : [])];
  if (!chat.forkFrom) return null;
  return ['--resume', chat.forkFrom, '--fork-session', ...(chat.resumeAt ? ['--resume-session-at', chat.resumeAt] : [])];
}

function spawnClaude(chat, args) {
  const c = cfg(), s = chat.settings;
  args = [...args];
  if (s.model) args.push('--model', s.model);
  if (s.effort) args.push('--effort', s.effort);
  if (s.permissionMode) args.push('--permission-mode', s.permissionMode);
  args.push(...c.get('extraArgs'));

  // File checkpointing is off by default in -p mode; /rewind needs it to restore files via `rewind_files`.
  const env = { ...process.env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1' };
  if (s.thinking === 'off') env.MAX_THINKING_TOKENS = '0';
  else if (/^\d+$/.test(s.thinking || '')) env.MAX_THINKING_TOKENS = s.thinking;
  // Prompt cache TTL (5m|1h; "auto" = leave to the CLI).
  const ttl = c.get('cacheTtl');
  if (ttl === '5m' || ttl === '1h') env.CLAUDE_CODE_PROMPT_CACHE_TTL = ttl;
  else delete env.CLAUDE_CODE_PROMPT_CACHE_TTL;
  // Auto-compact at this many tokens. The CLI compacts COMPACT_RESERVE below the window it is given (and caps it at the model's).
  delete env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  const limit = !chat.fullWindow && ClaudeBackend.hardLimit(); // fullWindow: ask for the models' own windows
  if (limit) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(limit + COMPACT_RESERVE);
  else delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const forward = ['MAX_THINKING_TOKENS', 'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING', 'CLAUDE_CODE_PROMPT_CACHE_TTL', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'];
  return spawnCli('claude', args, { cwd: chat.cwd, env, forward });
}

// Runs fn(ask) against a short-lived process; ask(request) sends one control request and resolves to its response payload.
function withProcess(chat, args, fn, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const p = spawnClaude(chat, [...STREAM_ARGS, ...args]), pending = new Map();
    let errTail = '', n = 0, over = false;
    const done = (err, res) => { over = true; clearTimeout(timer); try { p.kill(); } catch { /* gone */ } err ? reject(err) : resolve(res); };
    const timer = setTimeout(() => done(new Error(`timed out after ${timeoutMs / 1000}s`)), timeoutMs);
    p.stderr.on('data', d => { errTail = (errTail + d).slice(-500); });
    onJsonLines(p.stdout, ev => {
      const req = ev.type === 'control_response' && pending.get(ev.response?.request_id);
      if (!req) return;
      if (ev.response.subtype === 'error') req.reject(new Error(ev.response.error || 'error'));
      else req.resolve(ev.response.response || {});
    });
    p.on('error', e => done(new Error(`could not start claude: ${e.message}`)));
    p.on('close', code => { if (!over) done(new Error(`claude exited (code ${code}) ${errTail.trim()}`.trim())); });
    fn(request => new Promise((res, rej) => {
      const id = `req${++n}`;
      pending.set(id, { resolve: res, reject: rej });
      p.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n');
    })).then(res => done(null, res), done);
  });
}
const controlRequest = (chat, args, request) => withProcess(chat, args, ask => ask(request));

// The "default" entry of `initialize` describes the account's default model, even when the user's settings pick another one:
// describe the model a process without --model really uses (`get_settings`).
function withDefault(list, model) {
  if (!model) return list;
  const find = id => list.find(m => m.value !== 'default' && (m.value === id || m.resolvedModel === id));
  const hit = find(model) || find(model.replace(/\[1m\]$/i, ''));
  return list.map(m => m.value !== 'default' ? m : { ...(hit || m), value: 'default', resolvedModel: model, displayName: `Default (${hit?.displayName || model})` });
}

class ClaudeBackend {
  static id = 'claude';
  static label = 'Claude';
  static envRev = 0; // bumped when the cache TTL / auto-compact settings change (env vars read once at process start)
  static get quickModel() { return (cfg().get('titleModel') || '').trim(); } // titles; '' = the CLI default
  static caps = { cache: true, rewindFiles: true, bg: true, slashCommands: true };
  // Dropdown values (the first one is the fallback for an invalid default) and their labels where they differ.
  // package.json repeats the values as the enums of the claudeLite.default* settings.
  static CHOICES = {
    thinking: ['default', 'off', '4000', '16000', '32000', '64000'],
    permissionMode: ['auto', 'plan'],
  };
  static LABELS = { '': 'default', 4000: '4k', 16000: '16k', 32000: '32k', 64000: '64k' };
  static loginArgs = ['auth', 'login'];
  // No fallback model list on purpose: if the fetch fails the UI says so.
  static models = { state: 'loading', list: [], error: '', commands: [] };

  // The CLI's own auto-compact point in tokens (autoCompactTokens), 0 = its default. Autowork treats it as the hard limit.
  static hardLimit() { const n = Math.round(Number(cfg().get('autoCompactTokens')) || 0); return n > 0 ? Math.max(n, MIN_COMPACT) : 0; }

  // Where auto-compaction happens in a window of this size.
  static compactAt(window) { return Math.min(ClaudeBackend.hardLimit() || window, window - COMPACT_RESERVE); }

  // ---------- account and models (no process needed) ----------

  // true / false from `claude auth status` (JSON on stdout even when it exits non-zero); null = can't tell.
  static async loggedIn() {
    try { const j = JSON.parse((await runCli('claude', ['auth', 'status'])).out); return typeof j.loggedIn === 'boolean' ? j.loggedIn : null; }
    catch { return null; }
  }

  // Same data as the CLI's own /model picker: { list, commands }.
  // Resolves as soon as the list is known; the per-model details are filled into it afterwards, then onDetails() is called.
  static fetchModels(onDetails) {
    return new Promise((resolve, reject) => withProcess({ cwd: os.homedir(), settings: {}, fullWindow: true }, ['--no-session-persistence'], async ask => {
      const r = await ask({ subtype: 'initialize' });
      if (!r.models?.length) throw new Error('CLI returned no models');
      const applied = () => ask({ subtype: 'get_settings' }).then(x => x.applied, () => null);
      const current = await applied(), list = withDefault(r.models, current?.model);
      resolve({ list, commands: r.commands || [] });
      // Each model's default effort and context window: what the CLI reports after switching to it (nothing is saved).
      const window = () => ask({ subtype: 'get_context_usage' }).then(x => x.maxTokens, () => null);
      for (const m of list) {
        if (m.value === 'default') { m.defaultEffort = current?.effort || null; m.contextWindow = await window(); }
        else if (await ask({ subtype: 'set_model', model: m.value }).then(() => true, () => false)) {
          m.defaultEffort = (await applied())?.effort || null;
          m.contextWindow = await window();
        }
      }
    }).then(() => onDetails?.(), reject));
  }

  // ---------- one-shot calls that are not part of the session ----------

  // kind 'title': no tools, no MCP servers, no settings/CLAUDE.md, no Claude Code system prompt (it can only return text).
  // kind 'btw': a throwaway, tool-less fork of the session. Resolves to the reply text or throws.
  static oneShot(chat, prompt, kind, titleModel) {
    const args = kind === 'title'
      ? ['-p', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--system-prompt', 'You write short chat titles. Your whole reply is used verbatim as the title, so never add explanations.', '--output-format', 'json']
      : ['-p', ...resumeArgs(chat, true), '--no-session-persistence', '--tools', '', '--output-format', 'json'];
    const p = spawnClaude(kind === 'title' ? { ...chat, settings: { model: titleModel } } : chat, args); // no effort/perms/thinking for a title
    return new Promise((resolve, reject) => {
      let out = '', err = '';
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { err = (err + d).slice(-2000); });
      p.on('error', e => { err = e.message; });
      p.on('close', code => {
        let data;
        try { data = JSON.parse(out); } catch { return reject(new Error((err || out).trim() || '(no output)')); }
        if (data.is_error || code !== 0) return reject(new Error(data.result || data.errors?.join?.(' ') || err.trim() || `Claude exited (code ${code})`));
        resolve(data.result);
      });
      p.stdin.end(prompt);
    });
  }

  // Restores the files Edit/Write changed since a user message (needs the CLI's file checkpoints). Resolves to a note.
  static async restoreFiles(chat, target, sid) {
    try {
      const r = await controlRequest(chat, ['--resume', sid], { subtype: 'rewind_files', user_message_id: target.uuid });
      return r.error ? `Warning: files partly restored: ${r.error}` : 'Files edited since then were restored.';
    } catch (e) {
      return `Warning: files were not restored: ${e.message}`;
    }
  }

  // ---------- the process ----------

  constructor(session) {
    this.s = session;
    this.p = null;
    this.liveReqs = new Map(); // request_id -> { key, value } of setting changes awaiting the CLI's answer
    this.asks = new Map(); // request_id -> pending can_use_tool request
    this.resumeNote = ''; // shown when a turn the CLI starts by itself begins
  }

  start() {
    const s = this.s, chat = s.chat;
    // stdio: permission prompts arrive as can_use_tool requests (see handle).
    const extra = (cfg().get('extraPrompt') || '').trim();
    const p = this.p = spawnClaude(chat, [...STREAM_ARGS, '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--disallowed-tools', 'AskUserQuestion', ...(extra ? ['--append-system-prompt', extra] : []), ...(resumeArgs(chat) || [])]);
    let errTail = '';
    onJsonLines(p.stdout, ev => { try { this.handle(ev); } catch (e) { console.error('[claude-lite]', e); } });
    p.stderr.on('data', d => { errTail = (errTail + d).slice(-3000); });
    p.on('error', e => s.onExit(this, null, '', e.message));
    // 'close' (not 'exit'): fires only after stdout is drained, so a final result event is handled first.
    p.on('close', code => s.onExit(this, code, errTail));
  }

  kill() { try { this.p.kill(); } catch { /* already gone */ } }

  write(obj) { this.p.stdin.write(JSON.stringify(obj) + '\n'); }

  // One user turn. uuid = the CLI's file-checkpoint key for it (used by /rewind to restore files).
  send(text, uuid = crypto.randomUUID()) {
    this.reqAt = Date.now();
    this.write({ type: 'user', uuid, message: { role: 'user', content: text } });
  }

  nudge(text) { this.send(text); } // delivered between tool calls, no interrupt
  compact(prompt = '') { this.send(`/compact${prompt && ' ' + prompt}`); }
  interrupt() { this.write({ type: 'control_request', request_id: `int_${Date.now()}`, request: { subtype: 'interrupt' } }); }
  requestContext() { this.write({ type: 'control_request', request_id: 'ctx', request: { subtype: 'get_context_usage' } }); }

  // Applies a changed setting to the running process; the session hears about the CLI's answer through settingReply().
  apply(key, value) {
    const id = `set_${crypto.randomUUID()}`;
    this.liveReqs.set(id, { key, value });
    // set_model without a model means the account's default, not the configured one: name it.
    const sent = key === 'model' && !value ? ClaudeBackend.models.list.find(m => m.value === 'default')?.resolvedModel || '' : value;
    this.write({ type: 'control_request', request_id: id, request: LIVE[key](sent) });
  }

  // "Always allow" saves only the tool rules; the other suggestions (mode, directories) are broader than what the user is approving.
  rules(r) { return (r.permission_suggestions || []).filter(s => s.type === 'addRules'); }

  answer(id, decision) {
    const r = this.asks.get(id);
    if (!r) return;
    this.asks.delete(id);
    this.respond(id, decision === 'deny' ? { behavior: 'deny', message: 'The user denied this action' }
      : { behavior: 'allow', updatedInput: r.input, ...(decision === 'always' && { updatedPermissions: this.rules(r) }) });
  }

  respond(id, response) { this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } }); }

  // The model's window. get_context_usage reports the auto-compact window instead once we set one.
  windowOf(r) {
    if (r.autocompactSource !== 'env') return r.maxTokens;
    const listed = ClaudeBackend.models.list.find(m => m.resolvedModel === r.model || m.resolvedModel === `${r.model}[1m]`);
    return listed?.contextWindow || this.s.chat.context?.window || r.maxTokens; // unlisted (custom) model: the compact window
  }

  // ---------- stream-json events -> session hooks ----------

  handle(ev) {
    const s = this.s;
    if (ev.parent_tool_use_id) { // subagent: status line only - keep the main transcript clean
      if (ev.type === 'assistant') s.subagent(ev.parent_tool_use_id, (ev.message.content || []).filter(b => b.type === 'tool_use').pop());
      return;
    }
    // The CLI also starts turns by itself (when a background task finishes).
    if (ev.type === 'stream_event' || ev.type === 'assistant' || (ev.type === 'system' && ev.subtype === 'init')) {
      s.turnBegin(this.resumeNote);
      this.resumeNote = '';
    }
    switch (ev.type) {
      case 'system': return this.onSystem(ev);
      case 'rate_limit_event': {
        const w = ev.rate_limit_info?.unifiedWindows;
        if (w) s.rate([['5h', w.five_hour], ['7d', w.seven_day]].map(([k, x]) => ({ k, pct: x ? x.utilization * 100 : null, resetsAt: x?.resetsAt })));
        break;
      }
      case 'control_response': {
        const { request_id: id, subtype, error } = ev.response || {};
        if (id === 'ctx') { const r = ev.response.response; if (r?.maxTokens) s.usage({ used: r.totalTokens, window: this.windowOf(r), model: r.model }); }
        else if (this.liveReqs.has(id)) {
          const { key, value } = this.liveReqs.get(id);
          this.liveReqs.delete(id);
          s.settingReply(key, value, subtype === 'success' ? '' : error || 'refused');
        }
        break;
      }
      case 'control_request':
        if (ev.request?.subtype === 'can_use_tool') this.onAsk(ev);
        break;
      case 'control_cancel_request': this.asks.delete(ev.request_id); s.askGone(ev.request_id); break;
      case 'stream_event': this.onStream(ev.event); break;
      case 'assistant':
        if (ev.uuid) s.chat.lastUuid = ev.uuid;
        this.onAssistant(ev.message);
        break;
      case 'user': this.onToolResults(ev.message); break;
      case 'result':
        this.requestContext();
        this.asks.clear();
        s.result({
          failed: ev.is_error || (ev.subtype && ev.subtype !== 'success'),
          label: ev.subtype || 'error',
          error: `${ev.subtype}: ${ev.result || (ev.errors || []).join('; ') || 'error'}`,
          turns: ev.num_turns, ms: ev.duration_ms || 0,
        });
        break;
    }
  }

  onSystem(ev) {
    const s = this.s;
    switch (ev.subtype) {
      case 'init':
        this.activeModel = ev.model || this.activeModel;
        s.onInit(ev.session_id);
        break;
      case 'status':
        if (!ev.status || ev.status === 'requesting') s.waitingForModel();
        else s.status(ev.status === 'compacting' ? 'Compacting conversation...' : `${ev.status}...`);
        break;
      case 'compact_boundary': {
        const m = ev.compact_metadata || {};
        s.compacted({ trigger: m.trigger, pre: Number(m.pre_tokens) });
        break;
      }
      case 'api_retry': {
        const why = ev.error_status ? `${ev.error_status} ${ev.error || ''}` : (ev.error || 'no response');
        s.status(`API error (${String(why).trim()}) - retry ${ev.attempt}/${ev.max_retries} in ${Math.round((ev.retry_delay_ms || 0) / 1000)}s - Stop to give up`);
        break;
      }
      case 'background_tasks_changed': s.tasks(ev.tasks || []); break;
      case 'task_notification':
        if (ev.summary) { this.resumeNote = ev.summary; s.idleStatus(ev.summary); }
        break;
    }
  }

  onStream(e) {
    const s = this.s;
    switch (e.type) {
      case 'message_start':
        this.reqAt ??= Date.now(); // turns the CLI starts itself have no earlier mark
        this.reqModel = s.chat.applied.model ?? '';
        this.activeModel = e.message.model || this.activeModel;
        s.usage({ used: usedTokens(e.message.usage) });
        break;
      case 'message_delta': if (e.usage) s.usage({ used: usedTokens(e.usage) }); break;
      case 'content_block_start': {
        const b = e.content_block;
        if (b.type === 'text') s.textStart();
        else if (b.type === 'thinking') s.status('Thinking...');
        else if (b.type === 'tool_use') s.status(`Preparing ${b.name}...`); // its input is still streaming
        break;
      }
      case 'content_block_delta':
        if (e.delta.type === 'text_delta') s.textDelta(e.delta.text);
        break;
    }
  }

  onAssistant(msg) {
    if (msg.model && msg.model !== '<synthetic>') this.activeModel = msg.model;
    for (const b of msg.content || []) {
      if (b.type === 'text') this.s.textDone(b.text);
      else if (b.type === 'tool_use') this.s.toolStart(b);
    }
    this.noteCache(msg.usage);
    this.requestContext();
  }

  onToolResults(msg) {
    if (!Array.isArray(msg.content)) return;
    this.reqAt = Date.now(); // the CLI sends the next request right after the tool results
    for (const b of msg.content) if (b.type === 'tool_result') this.s.toolDone(b.tool_use_id, resultText(b.content), b.is_error);
  }

  // Prompt cache: each request that reads or writes it renews the TTL, counted from when the request was SENT (user turn written,
  // tool results received, or message_start as a fallback), not from the end of the response (that overestimates by the generation time).
  // The CLI reports no expiry time; the TTL is the 5m/1h bucket of the latest cache write (reads alone keep the previous TTL).
  noteCache(u) {
    const sent = this.reqAt ?? Date.now();
    this.reqAt = undefined;
    if (!u || !(u.cache_read_input_tokens || u.cache_creation_input_tokens)) return;
    const w = u.cache_creation || {}, chat = this.s.chat;
    const model = this.reqModel ?? chat.applied.model ?? ''; // a prompt cache belongs to the one model that wrote it
    const ttl = w.ephemeral_1h_input_tokens ? 3600e3 : w.ephemeral_5m_input_tokens ? 300e3 : chat.caches?.[model]?.ttl;
    if (ttl) this.s.cache(model, ttl, sent);
  }

  onAsk({ request_id: id, request: r }) {
    if (r.tool_name === 'AskUserQuestion') return this.respond(id, { behavior: 'deny', message: 'Questions are not supported in this chat UI. Decide yourself or ask in plain text.' });
    this.asks.set(id, r);
    this.s.ask({ id, name: r.tool_name, input: r.input, canAlways: this.rules(r).length > 0 });
  }
}

module.exports = { ClaudeBackend };
