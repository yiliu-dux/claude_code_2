// Claude Lite - a thin VS Code wrapper around `claude -p --input-format stream-json`.
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');

const cfg = () => vscode.workspace.getConfiguration('claudeLite');
let statusItem;

// ---------- storage: one <id>.json (source of truth) + <id>.md (readable/greppable) per chat ----------

function chatsDir() {
  const d = cfg().get('chatsDir') || path.join(os.homedir(), '.claude-lite', 'chats');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const chatFile = (id, ext) => path.join(chatsDir(), `${id}.${ext}`);

function newChat() {
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  return {
    id: `${ts}_${crypto.randomBytes(2).toString('hex')}`,
    title: 'New chat',
    cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir(),
    sessionId: null,
    created: Date.now(),
    updated: Date.now(),
    settings: checkDefaults().settings,
    context: null,
    messages: [], // { role: 'user'|'assistant'|'tool'|'info'|'btw', md }
  };
}

function archiveDir() {
  const d = path.join(chatsDir(), 'archive');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function loadChat(id, dir = chatsDir()) {
  return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
}

function listChats(dir = chatsDir()) {
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => { try { return loadChat(f.slice(0, -5), dir); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => b.updated - a.updated);
}

function saveChat(chat) {
  chat.updated = Date.now();
  fs.writeFileSync(chatFile(chat.id, 'json'), JSON.stringify(chat, null, 1));
  fs.writeFileSync(chatFile(chat.id, 'md'), toMarkdown(chat));
}

function toMarkdown(chat) {
  const head = `# ${chat.title}\n\n_${new Date(chat.created).toLocaleString()} | cwd \`${chat.cwd}\` | session \`${chat.sessionId || '-'}\`_\n`;
  const body = chat.messages.map(m =>
    m.role === 'user' ? `## You${m.rewound ? ' (rewound)' : ''}\n\n${m.md}` :
    m.role === 'assistant' ? `## Claude${m.rewound ? ' (rewound)' : ''}\n\n${m.md}` :
    m.role === 'info' ? `## System\n\n${m.md}` : m.md);
  return [head, ...body].join('\n\n') + '\n';
}

// ---------- markdown helpers ----------

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const trunc = (s, n) => (s.length > n ? s.slice(0, n) + `\n... (${s.length - n} more chars)` : s);
function fence(lang, s) {
  let t = '```';
  while (s.includes(t)) t += '`';
  return `${t}${lang}\n${s}\n${t}`;
}

// ---------- Edit diffs (webview only; the stored md keeps the plain ```diff fence) ----------

// Diff of two arrays: [[op, item], ...] with op ' ' (same), '-' or '+'. The common head and tail are trimmed first,
// and a huge middle part is not diffed (all removed + all added).
function diffSeq(a, b) {
  let s = 0, ea = a.length, eb = b.length;
  while (s < ea && s < eb && a[s] === b[s]) s++;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const out = a.slice(0, s).map(x => [' ', x]);
  const A = a.slice(s, ea), B = b.slice(s, eb), n = A.length, m = B.length;
  if (n * m > 2e6) {
    A.forEach(x => out.push(['-', x]));
    B.forEach(x => out.push(['+', x]));
  } else {
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { out.push([' ', A[i]]); i++; j++; }
      else if (L[i + 1][j] >= L[i][j + 1]) out.push(['-', A[i++]]);
      else out.push(['+', B[j++]]);
    }
    while (i < n) out.push(['-', A[i++]]);
    while (j < m) out.push(['+', B[j++]]);
  }
  for (let k = ea; k < a.length; k++) out.push([' ', a[k]]);
  return out;
}

// Highlights the changed words of a removed/added line pair. Returns null when the two lines share too little
// (then the whole-line colors are clearer than a patchwork of marks).
function wordDiff(o, n) {
  const tok = s => s.match(/\w+|\s+|[^\w\s]/g) || [];
  const ops = diffSeq(tok(o), tok(n));
  const same = ops.reduce((k, [op, t]) => k + (op === ' ' ? t.length : 0), 0);
  if (same < 0.4 * Math.max(o.length, n.length)) return null;
  // Runs: {same} or {o, n} (changed text on each side). Adjacent changes become one run, and a short punctuation/space-only
  // match between two changes (a stray "`" or ", " that happens to occur on both sides) is absorbed, so one continuous
  // insertion is one highlight instead of a patchwork.
  const runs = [];
  for (const [op, t] of ops) {
    const last = runs[runs.length - 1];
    if (op === ' ') { if (last && last.same != null) last.same += t; else runs.push({ same: t }); }
    else {
      const r = last && last.same == null ? last : runs[runs.push({ o: '', n: '' }) - 1];
      r[op === '-' ? 'o' : 'n'] += t;
    }
  }
  for (let i = runs.length - 2; i > 0; i--) {
    const r = runs[i];
    if (r.same != null && r.same.length <= 3 && !/\w/.test(r.same) && runs[i - 1].same == null && runs[i + 1].same == null) {
      const a = runs[i - 1], b = runs[i + 1];
      a.o += r.same + b.o; a.n += r.same + b.n;
      runs.splice(i, 2);
    }
  }
  let oh = '', nh = '';
  for (const r of runs) {
    if (r.same != null) { oh += esc(r.same); nh += esc(r.same); continue; }
    if (r.o) oh += `<mark class="w">${esc(r.o)}</mark>`;
    if (r.n) nh += `<mark class="w">${esc(r.n)}</mark>`;
  }
  return [oh, nh];
}

// text = the body of toolMd()'s diff fence: old lines prefixed "- ", then new lines prefixed "+ ", optionally a "... (N more chars)" note.
function diffHtml(text) {
  const oldL = [], newL = [];
  let note = '';
  for (const l of text.split('\n')) {
    if (l === '+' || l.startsWith('+ ')) newL.push(l.slice(2));
    else if (l === '-' || l.startsWith('- ')) oldL.push(l.slice(2));
    else note += (note && '\n') + l;
  }
  if (oldL.length === 1 && oldL[0] === '') oldL.length = 0; // empty old_string (new content only)
  const row = (cls, sign, html) => `<div class="dl ${cls}" data-s="${sign}">${html || ' '}</div>`;
  const ops = diffSeq(oldL, newL);
  let rows = '';
  for (let i = 0; i < ops.length;) {
    if (ops[i][0] === ' ') { rows += row('ctx', ' ', esc(ops[i++][1])); continue; }
    const dels = [], adds = [];
    while (i < ops.length && ops[i][0] !== ' ') (ops[i][0] === '-' ? dels : adds).push(ops[i++][1]);
    const k = Math.min(dels.length, adds.length);
    const dh = dels.map(esc), ah = adds.map(esc);
    for (let j = 0; j < k; j++) { const w = wordDiff(dels[j], adds[j]); if (w) [dh[j], ah[j]] = w; }
    rows += dh.map(h => row('del', '-', h)).join('') + ah.map(h => row('add', '+', h)).join('');
  }
  if (note) rows += row('note', ' ', esc(note));
  return `<div class="diff"><button class="dopen" title="Open this change in VS Code's diff editor">Open diff</button>${rows}</div>`;
}

// Native diff editor for an Edit block: the two sides are virtual documents (scheme claudelite-diff), kept in memory.
const diffDocs = new Map();
const diffProvider = { provideTextDocumentContent: uri => diffDocs.get(uri.query) ?? '' };
// Old chats have no stored `edit`; rebuild both sides from the (possibly truncated) ```diff fence in the md.
function editSides(m) {
  if (m.edit) return m.edit;
  const mm = /^(`{3,})diff\n([\s\S]*?)\n\1$/m.exec(m.md || '');
  if (!mm) return null;
  const o = [], n = [];
  for (const l of mm[2].split('\n')) {
    if (l === '+' || l.startsWith('+ ')) n.push(l.slice(2));
    else if (l === '-' || l.startsWith('- ')) o.push(l.slice(2));
  }
  return { old: o.join('\n'), new: n.join('\n') };
}
function openEditDiff(m) {
  const sides = editSides(m);
  if (!sides) return false;
  const base = path.basename(m.file || 'edit');
  const mk = (side, text) => {
    const key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${side}`;
    diffDocs.set(key, text);
    return vscode.Uri.from({ scheme: 'claudelite-diff', path: `/${base}`, query: key });
  };
  vscode.commands.executeCommand('vscode.diff', mk('o', sides.old), mk('n', sides.new), `${base} (Edit)`, { viewColumn: vscode.ViewColumn.Beside, preview: false });
  return true;
}

// User text is shown verbatim: markdown would collapse repeated blank lines and turn a line starting
// with "# " into a heading. Everything the agent writes (assistant/tool/info) is markdown and renders through the CLI's renderer.
// Tool messages: the ```diff fence (Edit) is swapped for a placeholder before rendering and replaced by diffHtml() afterwards.
const DIFF_MARK = 'CLAUDELITEDIFFPLACEHOLDER';
async function render(md, role) {
  if (role === 'user') return `<p>${esc(md)}</p>`;
  let diff = null, src = md;
  if (role === 'tool') src = md.replace(/^(`{3,})diff\n([\s\S]*?)\n\1$/m, (_, __, t) => { diff = diffHtml(t); return DIFF_MARK; });
  try {
    const html = await vscode.commands.executeCommand('markdown.api.render', src);
    // the renderer may add attributes to the <p> (class="code-line" data-line=...), so match any
    return diff ? html.replace(new RegExp(`<p\\b[^>]*>\\s*${DIFF_MARK}\\s*</p>|${DIFF_MARK}`), () => diff) : html;
  } catch { return `<pre>${esc(md)}</pre>`; }
}

// ---------- clickable file paths in rendered output ----------

// A path (Windows, UNC, POSIX, ~/, ./ or relative) followed by an optional :line[:col] or #L<line>[C<col>].
const PATH = String.raw`(?:[A-Za-z]:[\\/]|\\\\|~?/|\.{1,2}[\\/])?(?:[\w.@+-]+[\\/])*[\w.@+-]*[\w@+-]`;
const LOC = String.raw`(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?)?`;
const PATH_RE = new RegExp(String.raw`(?<![\w/\\.~:-])(${PATH})${LOC}`, 'g');
const HREF_RE = new RegExp(`^(${PATH})${LOC}$`);

let wslCache, wslPending;
// { root: '\\wsl.localhost\<distro>\', home: '/home/<user>' }, or null. Resolved once, asynchronously (never blocks the
// extension host); linkPaths() awaits wslReady() first, so this sync getter only sees the cached value.
function wslInfo() { return wslCache ?? null; }
function wslReady() {
  if (wslCache !== undefined) return Promise.resolve(wslCache);
  return wslPending ??= new Promise(resolve => {
    cp.execFile('wsl.exe', ['--', 'sh', '-c', 'wslpath -w /; echo "$HOME"'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (err, out) => {
      const [root, home] = err ? [] : out.trim().split(/\r?\n/);
      resolve(wslCache = root && home ? { root, home } : null);
    });
  });
}

// Maps a path as the agent wrote it to an existing file this extension host can open, else null.
// Covers Windows, Git Bash (/c/...), WSL (/mnt/c/..., /home/... via \\wsl.localhost) and Windows paths seen from Linux.
function hostPath(p, cwd) {
  if (process.platform !== 'win32') {
    const m = /^([a-z]):[\\/](.*)/i.exec(p);
    if (m) p = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
    else if (p.startsWith('~')) p = os.homedir() + p.slice(1);
  } else {
    const useWsl = cfg().get('useWsl'), drive = (useWsl ? /^\/mnt\/([a-z])(?=\/|$)/i : /^\/(?:mnt\/)?([a-z])(?=\/|$)/i).exec(p);
    if (drive) p = `${drive[1]}:${p.slice(drive[0].length) || '/'}`;
    else if (useWsl && /^[~/]/.test(p)) {
      const w = wslInfo();
      if (!w) return null;
      p = path.join(w.root, p.startsWith('~') ? w.home + p.slice(1) : p);
    } else if (p.startsWith('~')) p = os.homedir() + p.slice(1);
  }
  const abs = path.resolve(cwd, p);
  try { return fs.statSync(abs, { throwIfNoEntry: false })?.isFile() ? abs : null; }
  catch { return null; } // EACCES (e.g. WindowsApps\py.exe alias), EINVAL, ENAMETOOLONG...: not a link, and must not abort the chat's init
}

// Turns file paths in rendered HTML (text and scheme-less <a href>s) into links the webview opens via `open`.
// A path with no root and no leading ./ or ../ ("README.md", "src/util.js") is partial: it may name any file with that tail.
const isPartial = p => !/^(?:[A-Za-z]:|[\\/~]|\.{1,2}[\\/])/.test(p);
const samePath = process.platform === 'win32' ? s => s.replace(/\\/g, '/').toLowerCase() : s => s.replace(/\\/g, '/');

// `recent` = host paths of files the chat worked on, most recent first. A partial path matches the first of them that ends with it;
// otherwise (and for explicit paths) it resolves against the cwd as before.
async function linkPaths(html, cwd, recent = []) {
  if (process.platform === 'win32' && cfg().get('useWsl')) await wslReady();
  const memo = new Map(); // the same path often appears several times in one message
  const resolve = p => {
    if (!memo.has(p)) {
      const tail = '/' + samePath(p);
      memo.set(p, (isPartial(p) && recent.find(f => samePath(f).endsWith(tail))) || hostPath(p, cwd));
    }
    return memo.get(p);
  };
  const attrs = (p, l1, c1, l2, c2) => {
    const file = resolve(p);
    return file && `data-file="${esc(file)}" data-line="${l1 || l2 || ''}" data-col="${c1 || c2 || ''}" title="${esc(file)}"`;
  };
  let inLink = false;
  return html.split(/(<[^>]*>)/).map((s, i) => {
    if (i % 2) { // tag
      if (/^<\/a>/i.test(s)) inLink = false;
      if (!/^<a\b/i.test(s)) return s;
      inLink = true;
      const href = /\bhref="([^"]*)"/.exec(s)?.[1];
      if (!href || /^[a-z][\w+.-]+:/i.test(href)) return s;
      let m;
      try { m = HREF_RE.exec(decodeURIComponent(href)); } catch { return s; }
      const a = m && attrs(...m.slice(1));
      return a ? `<a ${a}>` : s;
    }
    if (inLink) return s;
    return s.replace(PATH_RE, (all, ...g) => {
      if (!/[\\/.]/.test(g[0])) return all; // plain words: not worth a filesystem check
      const a = attrs(...g.slice(0, 5));
      return a ? `<a ${a}>${all}</a>` : all;
    });
  }).join('');
}

// started/ended are epoch ms: the summary shows the duration once the result is in (the start time is the margin timestamp).
function toolMd(block, result, isErr, started, ended) {
  const i = block.input || {};
  const sum = String(i.command || i.file_path || i.pattern || i.url || i.query || i.description || i.prompt || '').split('\n')[0];
  let body;
  if (i.old_string != null && i.new_string != null) {
    const pre = (s, p) => s.split('\n').map(l => p + l).join('\n');
    body = fence('diff', trunc(pre(i.old_string, '- ') + '\n' + pre(i.new_string, '+ '), 4000));
  } else if (i.command) body = fence('sh', i.command);
  else if (i.content != null) body = fence('', trunc(String(i.content), 4000));
  else body = fence('json', trunc(JSON.stringify(i, null, 2), 4000));
  const secs = result != null && started && ended ? `, ${((ended - started) / 1000).toFixed(1)}s` : '';
  const mark = result == null ? ' (running)' : isErr ? ` (error${secs})` : ` (done${secs})`;
  let md = `<details><summary><b>${esc(block.name)}</b> <code>${esc(sum.slice(0, 100))}</code>${mark}</summary>\n\n${body}\n`;
  if (result != null) md += `\n**${isErr ? 'Error' : 'Result'}**\n\n${fence('', trunc(result, 3000))}\n`;
  return md + '\n</details>';
}

// Short description of a tool call for the status line, e.g. 'Bash: Run the tests' or 'Read: extension.js'.
function toolLabel(b) {
  const i = b.input || {}, file = i.file_path || i.notebook_path;
  let what = b.name === 'Bash' ? i.description || i.command
    : file ? String(file).split(/[\\/]/).pop()
    : i.pattern || i.url || i.query || i.description || i.skill || '';
  what = String(what || '').split('\n')[0];
  if (what.length > 80) what = what.slice(0, 77) + '...';
  return what ? `${b.name}: ${what}` : b.name;
}

// What a permission card shows for a tool: the part of its input the user is actually approving.
function askDetail(name, input = {}) {
  const text = name === 'Bash' ? input.command : name === 'ExitPlanMode' ? input.plan : input.file_path || input.notebook_path;
  return text ?? JSON.stringify(input, null, 2);
}

const resultText = c => typeof c === 'string' ? c
  : Array.isArray(c) ? c.map(x => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n') : '';

// ---------- DeepSeek mode: one global switch that routes every chat through DeepSeek's Anthropic-compatible API ----------

// A claude process pointed at DeepSeek answers its `initialize` control request with Anthropic's built-in model
// list (plus the env's model echoed back as "Custom model"), so the DeepSeek models come from a setting instead.
const deepseekOn = () => !!cfg().get('deepseek.enabled');
const deepseekModels = () => (cfg().get('deepseek.models') || '').split(',')
  .map(v => v.trim()).filter(Boolean)
  .map(v => ({ value: v, resolvedModel: v, displayName: v, description: 'DeepSeek', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }));
const deepseekDefaultModel = () => deepseekModels()[0]?.value || '';
// Bumped whenever the endpoint/token/window change: a process started before that holds the old values, so it
// needs a restart. A counter, not the values, so the token is never written into a chat file.
let dsEnvRev = 0;
// Same idea for the cache TTL / auto-compact threshold settings (env vars read once at process start).
let cacheEnvRev = 0;

// The model a chat falls back to under the current provider (DeepSeek: first of its list, else the configured default).
// Deliberately not normalized against the model list: that list still belongs to the other provider right after a switch.
const providerDefaultModel = () => deepseekOn() ? deepseekDefaultModel() : (cfg().get('defaultModel') || '');

// ---------- spawning claude (Windows or WSL) with the chat's model settings ----------

const AW_MARKER = '[[compact+continue]]'; // autowork: the agent's "compact me and continue" signal
const awNudges = () => (cfg().get('autoworkNudges') || []).map(Number).filter(n => n > 0 && n < 100).sort((a, b) => a - b); // context % at which the agent is reminded
const hardLimit = () => { const n = Number(cfg().get('autoCompactPercent')); return n >= 1 && n <= 100 ? Math.round(n) : 0; }; // the CLI's own auto-compact %, 0 = its default
const STREAM_ARGS =['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];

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

  // Vars the child needs from our environment (WSL only forwards what WSLENV lists).
  const forward = ['MAX_THINKING_TOKENS', 'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING'];
  if (deepseekOn()) {
    env.ANTHROPIC_BASE_URL = c.get('deepseek.baseUrl') || 'https://api.deepseek.com/anthropic';
    env.ANTHROPIC_AUTH_TOKEN = c.get('deepseek.authToken') || '';
    env.ANTHROPIC_MODEL = s.model || deepseekDefaultModel(); // never fall back to a claude model name: DeepSeek bills it as v4-pro
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(c.get('deepseek.autoCompactWindow') || '');
    forward.push('ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  } else {
    // Prompt cache TTL (5m|1h; "auto" = leave to the CLI) - not sent to DeepSeek, which has no prompt cache fields.
    const ttl = c.get('cacheTtl');
    if (ttl === '5m' || ttl === '1h') env.CLAUDE_CODE_PROMPT_CACHE_TTL = ttl;
    else delete env.CLAUDE_CODE_PROMPT_CACHE_TTL;
    forward.push('CLAUDE_CODE_PROMPT_CACHE_TTL');
  }
  // Auto-compact at this % of the context window (only lowers the CLI's own threshold). DeepSeek mode sets its window above.
  if (hardLimit()) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(hardLimit());
  else delete env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  forward.push('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE');

  let cmd = c.get('claudePath') || 'claude', cwd = chat.cwd;
  if (c.get('useWsl')) {
    args = ['--cd', cwd, '--', 'bash', '-lc', 'exec claude "$@"', 'claude', ...args];
    cmd = 'wsl.exe';
    cwd = undefined;
    env.WSLENV = [env.WSLENV, ...forward].filter(Boolean).join(':');
  }
  const p = cp.spawn(cmd, args, { cwd, env, windowsHide: true });
  // A missing cwd makes spawn fail with a misleading "spawn claude ENOENT"; say what is really wrong.
  // Registered first, so the callers' 'error' handlers see the corrected message.
  if (cwd && !fs.existsSync(cwd)) p.on('error', e => { e.message = `working directory does not exist: ${cwd}`; });
  p.stdout.setEncoding('utf8'); // decodes multi-byte characters split across chunks
  p.stderr.setEncoding('utf8');
  p.stdin.on('error', () => { /* process gone; reported by its 'error' / 'close' handlers */ });
  return p;
}

// Calls onEvent for each JSON line of a stream; other lines are skipped.
function onJsonLines(stream, onEvent) {
  let buf = '';
  stream.on('data', d => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      onEvent(ev);
    }
  });
}

// One stream-json control request against a short-lived process; resolves to the response payload or throws.
function controlRequest(chat, args, request, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const p = spawnClaude(chat, [...STREAM_ARGS, ...args]);
    let errTail = '';
    const done = (err, res) => { clearTimeout(timer); try { p.kill(); } catch { /* gone */ } err ? reject(new Error(err)) : resolve(res); };
    const timer = setTimeout(() => done(`timed out after ${timeoutMs / 1000}s`), timeoutMs);
    p.stderr.on('data', d => { errTail = (errTail + d).slice(-500); });
    onJsonLines(p.stdout, ev => {
      if (ev.type !== 'control_response' || ev.response?.request_id !== 'req') return;
      if (ev.response.subtype === 'error') done(ev.response.error || 'error');
      else done(null, ev.response.response || {});
    });
    p.on('error', e => done(`could not start claude: ${e.message}`));
    p.on('close', code => done(`claude exited (code ${code}) ${errTail.trim()}`.trim()));
    p.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'req', request }) + '\n');
  });
}

// ---------- model list: asked from the CLI itself (same data as its /model picker) ----------

// No fallback list on purpose: if the fetch fails the UI says so.
let models = { state: 'loading', list: [], error: '', source: 'cli' }, modelFetch = null;

// Maps an alias / ID / display name ("Opus 5.5") to the CLI's value. ok=null means "can't tell yet".
function normalizeModel(v) {
  v = (v || '').trim();
  if (!v) return { value: '', ok: true, info: models.list.find(x => x.value === 'default') };
  if (models.state !== 'ok') return { value: v, ok: null };
  // Match the list verbatim first: some entries carry a [1m] suffix in their value already (the CLI's own
  // Fable, and DeepSeek's models), and the suffix handling below would strip it and never find them.
  const eqv = s => s && s.toLowerCase() === v.toLowerCase();
  const exact = models.list.find(x => eqv(x.value)) || models.list.find(x => eqv(x.displayName));
  if (exact) return { value: exact.value === 'default' ? '' : exact.value, ok: true, info: exact };
  const base = v.replace(/\[1m\]$/i, ''), suffix = v.slice(base.length).toLowerCase();
  const eq = s => s && s.toLowerCase() === base.toLowerCase();
  const m = models.list.find(x => eq(x.value)) || models.list.find(x => eq(x.displayName));
  if (m) return { value: m.value === 'default' ? '' : m.value + suffix, ok: true, info: m };
  // A pinned full ID (e.g. claude-opus-5-5) stays pinned rather than becoming a floating alias.
  const r = models.list.find(x => eq(x.resolvedModel));
  return r ? { value: r.resolvedModel + suffix, ok: true, info: r } : { value: v, ok: false };
}
const supportsEffort = (info, level) => !!info.supportsEffort && (!info.supportedEffortLevels || info.supportedEffortLevels.includes(level));

function postModels(target) {
  for (const s of target ? [target] : ChatSession.sessions.values()) s.post({ type: 'models', ...models });
}

// Fix up chats whose model was set before the current list was known (e.g. "Opus 5.5" -> "opus").
function normalizeChats() {
  for (const s of ChatSession.sessions.values()) {
    const m = normalizeModel(s.chat.settings.model), renamed = m.ok && m.value !== s.chat.settings.model;
    if (m.ok === false) s.note(`Warning: model "${s.chat.settings.model}" isn't in the model list`);
    if (renamed) { // only the spelling changes: keep what the process and its cache are recorded under in step
      const old = s.chat.settings.model;
      s.chat.settings.model = m.value;
      if (s.chat.applied.model === old) s.chat.applied.model = m.value;
      const c = s.chat.caches; if (c?.[old]) { c[m.value] = c[old]; delete c[old]; }
    }
    const effortFix = s.checkEffort();
    if (effortFix) s.note(effortFix);
    if (renamed || effortFix) saveChat(s.chat);
    s.post({ type: 'setting', key: 'model', value: s.chat.settings.model });
  }
  warnDefaults();
}

// Fetched on every activation and on "Refresh Models"; resolves to the list, or null on failure.
function fetchModels() {
  if (modelFetch) return modelFetch;
  // DeepSeek mode needs no process: the CLI only knows Anthropic's models, so the list is the setting.
  if (deepseekOn()) {
    const list = deepseekModels();
    models = list.length ? { state: 'ok', list, error: '', source: 'deepseek' }
      : { state: 'error', list: [], error: 'claudeLite.deepseek.models is empty', source: 'deepseek' };
    if (models.state === 'ok') normalizeChats();
    postModels();
    return Promise.resolve(models.state === 'ok' ? models.list : null);
  }
  models = { ...models, state: 'loading', error: '', source: 'cli' };
  postModels();
  return modelFetch = (async () => {
    try {
      // Logged out, the CLI's list lacks the models, which would show up as a misleading "default model isn't in the list".
      if (await loggedIn() === false) { offerLogin(); throw new Error('Not logged in (run claude auth login)'); }
      const r = await controlRequest({ cwd: os.homedir(), settings: {} }, [], { subtype: 'initialize' });
      if (!r.models?.length) throw new Error('CLI returned no models');
      models = { state: 'ok', list: r.models, error: '', source: 'cli', commands: r.commands || [] };
    } catch (e) {
      models = { state: 'error', list: [], error: e.message, source: 'cli' };
    }
    modelFetch = null;
    // Normalize first, so the webview rebuilds the dropdown around the final value instead of keeping a stale "(custom)".
    if (models.state === 'ok') normalizeChats();
    postModels();
    return models.state === 'ok' ? models.list : null;
  })();
}

// ---------- validating user defaults against what the CLI / this UI actually support ----------

// Dropdown values (the first one is the fallback for an invalid default) and their labels where they differ.
// package.json repeats the values as the enums of the claudeLite.default* settings.
const CHOICES = {
  effort: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
  thinking: ['default', 'off', '4000', '16000', '32000', '64000'],
  permissionMode: ['auto', 'acceptEdits', 'dontAsk', 'plan', 'bypassPermissions'],
};
const LABELS = { '': 'default', 4000: '4k', 16000: '16k', 32000: '32k', 64000: '64k', bypassPermissions: 'bypass' };
const label = v => LABELS[v] ?? v;
const OPTIONS = Object.fromEntries(Object.entries(CHOICES).map(([k, vs]) => [k, vs.map(v => [v, label(v)])]));
// The per-chat settings that change on the running process: name for notes, and the control request that applies a value
// (start() passes the same values as flags/env). The CLI uses a change from the next API request on, never the one in flight.
const SETTINGS = {
  model: { name: 'Model', req: v => ({ subtype: 'set_model', model: v || undefined }) },
  effort: { name: 'Effort', req: v => ({ subtype: 'apply_flag_settings', settings: { effortLevel: v || null } }) },
  thinking: { name: 'Thinking', req: v => ({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: v === 'off' ? 0 : /^\d+$/.test(v) ? Number(v) : null }) },
  permissionMode: { name: 'Permissions', req: v => ({ subtype: 'set_permission_mode', mode: v }) },
};

// Returns sanitized defaults plus a list of problems (invalid values fall back to the CLI default).
function checkDefaults() {
  const c = cfg(), problems = [];
  // Under DeepSeek the claudeLite.defaultModel (a Claude alias) is meaningless: the first DeepSeek model is the default.
  const s = { model: deepseekOn() ? deepseekDefaultModel() : c.get('defaultModel'), effort: c.get('defaultEffort'), thinking: c.get('defaultThinking'), permissionMode: c.get('defaultPermissionMode') };
  const m = normalizeModel(s.model);
  if (m.ok === false) { problems.push(`Default model "${s.model}" isn't in the model list`); s.model = ''; }
  else s.model = m.value;
  for (const [k, list] of Object.entries(CHOICES)) {
    if (!list.includes(s[k] ?? '')) { problems.push(`Default ${k} "${s[k]}" isn't one of: ${list.filter(Boolean).join(', ')}`); s[k] = list[0]; }
  }
  if (s.effort && m.info && !supportsEffort(m.info, s.effort)) {
    problems.push(`${m.info.displayName} doesn't support effort "${s.effort}"`);
    s.effort = '';
  }
  return { settings: s, problems };
}

async function warnDefaults() {
  const { problems } = checkDefaults();
  if (!problems.length) return;
  const pick = await vscode.window.showWarningMessage(`Claude Lite: ${problems.join('; ')}. Using the CLI default instead.`, 'Open Settings');
  if (pick) vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.claude-lite');
}

// ---------- CLI update check (check only; `claude update` itself installs, so it only runs when the user clicks) ----------

function claudeCmd(cliArgs) {
  return cfg().get('useWsl')
    ? ['wsl.exe', ['--', 'bash', '-lc', 'exec claude "$@"', 'claude', ...cliArgs]]
    : [cfg().get('claudePath') || 'claude', cliArgs];
}

function installedVersion() {
  const [cmd, args] = claudeCmd(['--version']);
  return new Promise((resolve, reject) => cp.execFile(cmd, args, { windowsHide: true, timeout: 30_000 }, (err, out) => {
    const v = /\d+\.\d+\.\d+/.exec(out || '');
    if (v) resolve(v[0]); else reject(err || new Error(`unexpected output: ${out}`));
  }));
}

// The CLI's update channel ("latest" or "stable"); only readable from the Windows-side settings file.
function updateChannel() {
  if (cfg().get('useWsl')) return 'latest';
  try {
    const ch = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).autoUpdatesChannel;
    return ch === 'stable' ? 'stable' : 'latest';
  } catch { return 'latest'; }
}

function publishedVersion(channel) {
  return new Promise((resolve, reject) => {
    const req = https.get('https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags', { timeout: 15_000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => body += d);
      res.on('end', () => {
        try {
          const v = JSON.parse(body)[channel];
          if (v) resolve(v); else reject(new Error(`no "${channel}" version in registry response`));
        } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('registry request timed out')));
    req.on('error', reject);
  });
}

const olderThan = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
};

async function checkForUpdate() {
  if (!cfg().get('checkForUpdates')) return;
  const channel = updateChannel();
  let have, want;
  try {
    [have, want] = await Promise.all([installedVersion(), publishedVersion(channel)]);
  } catch (e) {
    console.warn(`Claude Lite: update check failed - ${e.message}`);
    return;
  }
  if (!olderThan(have, want)) return;
  const pick = await vscode.window.showWarningMessage(
    `Claude Lite: Claude Code ${have} is out of date (${channel}: ${want}).`, 'Run claude update', 'Disable Check');
  if (pick === 'Run claude update') {
    const [cmd, args] = claudeCmd(['update']);
    const term = vscode.window.createTerminal({ name: 'claude update', shellPath: cmd, shellArgs: args });
    term.show();
  } else if (pick === 'Disable Check') {
    cfg().update('checkForUpdates', false, vscode.ConfigurationTarget.Global);
  }
}

// ---------- login (checked before the model list; the login itself runs in a terminal) ----------

// true / false from `claude auth status` (JSON on stdout even when it exits non-zero); null = can't tell.
function loggedIn() {
  const [cmd, args] = claudeCmd(['auth', 'status']);
  return new Promise(resolve => cp.execFile(cmd, args, { windowsHide: true, timeout: 30_000 }, (err, out) => {
    try { const j = JSON.parse(out); resolve(typeof j.loggedIn === 'boolean' ? j.loggedIn : null); }
    catch { resolve(null); }
  }));
}

let loginTerm, loginPrompt = false;

function runLogin() {
  if (loginTerm && loginTerm.exitStatus === undefined) return loginTerm.show();
  const [cmd, args] = claudeCmd(['auth', 'login']);
  loginTerm = vscode.window.createTerminal({ name: 'claude login', shellPath: cmd, shellArgs: args });
  loginTerm.show();
}

async function offerLogin() {
  if (loginPrompt) return;
  loginPrompt = true;
  try {
    const pick = await vscode.window.showWarningMessage('Claude Lite: not logged in to Claude.', 'Log in');
    if (pick) runLogin();
  } finally { loginPrompt = false; }
}

// ---------- 5h / weekly usage (account-wide, so it lives in the status bar) ----------

let usageItem, globalState, lastUsage;
const planHot = () => [lastUsage?.five_hour, lastUsage?.seven_day].some(w => w && !(w.resetsAt && w.resetsAt * 1000 <= Date.now()) && w.utilization >= 0.95);

function relIn(resetsAt) {
  const m = Math.max(0, Math.round((resetsAt * 1000 - Date.now()) / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}

// Re-renders the usage everywhere (status bar + every chat tab). Called on new data and every minute.
function showUsage(w) {
  if (w) lastUsage = w;
  if (!lastUsage || !usageItem) return;
  const parts = [['5h', lastUsage.five_hour], ['7d', lastUsage.seven_day]].map(([k, x]) =>
    !x ? `(? / ${k})` :
    x.resetsAt && x.resetsAt * 1000 <= Date.now() ? `0% (reset / ${k})` :
    `${Math.round(x.utilization * 100)}% (${x.resetsAt ? relIn(x.resetsAt) : '?'} / ${k})`);
  const text = parts.join(' | ');
  const at = x => (x?.resetsAt ? new Date(x.resetsAt * 1000).toLocaleString() : '?');
  const title = `Claude plan usage (updated after each turn)\n5-hour window resets ${at(lastUsage.five_hour)}\nWeekly window resets ${at(lastUsage.seven_day)}`;
  usageItem.text = text;
  usageItem.tooltip = title;
  usageItem.show();
  for (const s of ChatSession.sessions.values()) s.post({ type: 'rate', text, title });
}

// ---------- a chat tab bound to one claude process ----------

class ChatSession {
  static sessions = new Map(); // chatId -> ChatSession
  static active = null;

  static open(chat, panel) {
    const existing = ChatSession.sessions.get(chat.id);
    if (existing && !panel) { existing.panel.reveal(); return existing; }
    // enableFindWidget must stay off: VS Code keeps that find widget alive with the webview, and when
    // the panel is maximized (= the editor part is hidden) the webview is released, which hides the
    // widget and makes it focus the webview; that focus makes VS Code un-maximize the panel right away.
    // The page implements Ctrl+F itself instead (media/webview.js, documented in CLAUDE.md).
    panel ??= vscode.window.createWebviewPanel('claudeLite.chat', chat.title, vscode.ViewColumn.Active,
      { ...webviewOptions(), enableFindWidget: false, retainContextWhenHidden: true });
    const s = new ChatSession(chat, panel);
    ChatSession.sessions.set(chat.id, s);
    return s;
  }

  constructor(chat, panel) {
    this.chat = chat;
    this.panel = panel;
    panel.iconPath = vscode.Uri.file(path.join(__dirname, 'icon.png'));
    this.proc = null;
    chat.applied ??= { ...chat.settings, deepseek: deepseekOn() }; // what the claude process has: its start values, then each change the CLI confirmed
    if (!CHOICES.permissionMode.includes(chat.settings.permissionMode)) chat.settings.permissionMode = chat.applied.permissionMode = CHOICES.permissionMode[0]; // e.g. the removed 'manual'
    if (chat.cache) { chat.caches = { [chat.cache.model ?? chat.settings.model ?? '']: { ttl: chat.cache.ttl, until: chat.cache.until } }; delete chat.cache; } // chats saved with a single cache
    this.liveReqs = new Map(); // request_id -> { key, value } of setting changes sent to the running process, awaiting the CLI's answer
    this.appliedCacheRev = null; // cacheTtl / autoCompactPercent in force when the process started
    this.appliedDsRev = null; // DeepSeek connection settings in force when the process started (see syncPending)
    this.busy = false;
    this.awFile = path.join(os.tmpdir(), `claude-lite-ctx-${chat.id}.txt`); // context usage for the agent (autowork on)
    this.awCompacting = false; // our /compact is running; its result triggers the continue message
    this.awBriefed = false; // the agent has been told the protocol (reset when autowork is switched off)
    this.awRuns = 0; // compact + continue rounds since the user's last message
    this.awNudged = 0; // nudges sent since the last compaction
    this.awLast = ''; // last text written to awFile
    this.streamIdx = null;
    this.tools = new Map(); // tool_use_id -> { idx, block }
    this.running = new Map(); // tool_use_id -> status label, for tools of the current turn without a result yet
    this.bg = []; // background tasks the CLI reports as running (it starts a new turn by itself when one finishes)
    this.asks = new Map(); // request_id -> pending can_use_tool request, waiting for the user's answer
    this.renderTimers = new Map();
    this.renderSeq = new Map(); // idx -> latest render request, so a slow older render can't overwrite a newer one
    this.disposed = false;
    panel.title = chat.title;
    panel.webview.options = webviewOptions();
    panel.webview.html = webviewHtml(panel.webview);
    panel.webview.onDidReceiveMessage(m => this.onMessage(m));
    panel.onDidChangeViewState(() => { if (panel.active) { ChatSession.active = this; this.updateStatusBar(); } });
    panel.onDidDispose(() => {
      this.disposed = true; // late async work (/btw answers, file restores) must not save or post anymore
      this.kill();
      try { fs.unlinkSync(this.awFile); } catch { /* never written */ }
      ChatSession.sessions.delete(chat.id);
      if (ChatSession.active === this) { ChatSession.active = null; statusItem.hide(); }
    });
    if (panel.active || !ChatSession.active) ChatSession.active = this; // restored background tabs don't take over
  }

  post(m) { if (!this.disposed) this.panel.webview.postMessage(m); }
  // Status line, left: what the agent is doing. Nothing else goes there. The timer on the right runs while busy;
  // `time` is the final duration it keeps showing once the turn is over.
  agent(text, time = '') { this.agentState = { text, time, since: Date.now() }; this.postAgent(); }
  // Sends the age, not the timestamp: the webview's clock can differ from the host's, which showed negative times.
  postAgent() {
    const { text, time, since } = this.agentState || { text: 'Ready', time: '', since: Date.now() };
    this.post({ type: 'agent', text, time, age: Date.now() - since });
  }
  // Status line, right: everything that isn't agent activity (setting changes, warnings, wrapper errors).
  note(text) { this.post({ type: 'note', text }); }
  async html(md, role, links = true) {
    const html = await render(md, role);
    if (!links) return html;
    try { return await linkPaths(html, this.chat.cwd, this.touchedFiles()); }
    catch { return html; } // link resolution is cosmetic: never let it stop a message (or the whole chat's init) from showing
  }

  // Files this chat's tool calls (Read/Edit/Write/...) worked on, as existing host paths, most recent first. A bare or partial path
  // in the text (e.g. "README.md") is matched against these before falling back to the cwd, since the agent usually means a file
  // it just touched. The `file` is stored on the tool message, so this also works for chats loaded from disk.
  touchedFiles() {
    const cache = this.fileCache ??= new Map(), seen = new Set(), out = []; // cache: as written -> host path or null (looked up once)
    for (let i = this.chat.messages.length - 1; i >= 0; i--) {
      const f = this.chat.messages[i].file;
      if (!f || seen.has(f)) continue;
      seen.add(f);
      if (!cache.has(f)) cache.set(f, hostPath(f, this.chat.cwd));
      if (cache.get(f)) out.push(cache.get(f));
    }
    return out;
  }

  async onMessage(m) {
    switch (m.type) {
      case 'ready': {
        const messages = await Promise.all(this.chat.messages.map(async (msg, idx) => ({ idx, role: msg.role, rewound: msg.rewound, html: await this.html(msg.md, msg.role), ts: this.stamp(idx), ctx: msg.ctx })));
        this.post({ type: 'init', chatId: this.chat.id, settings: this.chat.settings, options: OPTIONS, messages, busy: this.busy, deepseek: deepseekOn(), autowork: this.awOn(), asks: [...this.asks.keys()].map(id => this.askCard(id)) });
        this.postAgent();
        this.syncPending();
        this.postContext();
        this.postCache();
        showUsage();
        postModels(this);
        break;
      }
      case 'archive': // close first: an open tab would re-save the chat
        this.panel.dispose();
        moveChat(this.chat.id, chatsDir(), archiveDir());
        break;
      case 'pickChat': vscode.commands.executeCommand('claudeLite.openChat'); break;
      case 'refreshModels': fetchModels(); break;
      case 'restart':
        if (this.busy) { this.note('Stop the current turn before restarting'); break; }
        this.kill(); // the next message starts a fresh process (resuming the session) with the current settings
        this.note(this.proc === null ? 'Restarted - the next message starts a fresh process' : '');
        break;
      case 'toggleDeepseek': // global setting: onDidChangeConfiguration re-points every chat
        await cfg().update('deepseek.enabled', !deepseekOn(), vscode.ConfigurationTarget.Global); break;
      case 'toggleAutowork': // global setting: onDidChangeConfiguration updates every chat
        await cfg().update('autowork', !this.awOn(), vscode.ConfigurationTarget.Global); break;
      case 'settings': vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.claude-lite'); break;
      case 'send': this.send(m.text); break;
      case 'stop': this.stop(); break;
      case 'answer': this.answer(m.id, m.decision); break;
      case 'rewind': this.rewind(m.idx); break;
      case 'fork': this.fork(m.idx); break;
      case 'setting': this.applySetting(m.key, m.value); break;
      case 'customModel': {
        const v = await vscode.window.showInputBox({ prompt: 'Model alias or full ID', value: this.chat.settings.model || '', placeHolder: 'e.g. claude-opus-5-5 or opus[1m]' });
        if (v === undefined) break;
        const m = normalizeModel(v);
        this.post({ type: 'setting', key: 'model', value: m.value });
        this.applySetting('model', m.value);
        if (m.ok === false) this.note(`Warning: "${m.value}" isn't in the CLI's model list - the next message may fail`);
        break;
      }
      case 'transcript': openTranscript(this.chat); break;
      case 'navigate': vscode.commands.executeCommand(m.back ? 'workbench.action.navigateBack' : 'workbench.action.navigateForward'); break;
      case 'diff': {
        const msg = this.chat.messages[m.idx];
        if (!msg || msg.role !== 'tool' || !openEditDiff(msg)) this.note('Error: no diff to open for this message');
        break;
      }
      case 'open': {
        const pos = new vscode.Position(Math.max(0, m.line - 1), Math.max(0, m.col - 1));
        vscode.commands.executeCommand('vscode.open', vscode.Uri.file(m.file), { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(pos, pos) })
          .then(undefined, e => this.note(`Error: could not open ${m.file}: ${e.message}`));
        break;
      }
    }
  }

  applySetting(key, value) {
    if (this.chat.settings[key] === value) return;
    this.chat.settings[key] = value;
    this.live(key);
    const effortFix = key === 'model' ? this.checkEffort() : '';
    saveChat(this.chat);
    this.note(effortFix || (this.proc && this.busy ? `${SETTINGS[key].name}: applies from the next request` : ''));
    if (key === 'model') this.postCache();
  }

  // Sends a changed setting to the running process; chat.applied follows when the CLI confirms (see onLiveReply).
  // Without a process nothing is needed: start() passes the current settings.
  live(key) {
    if (!this.proc) return;
    const value = this.chat.settings[key] ?? '', id = `set_${crypto.randomUUID()}`;
    this.liveReqs.set(id, { key, value });
    this.proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: SETTINGS[key].req(value) }) + '\n');
  }

  // No fallback: a refused change is reported and the dropdown goes back to what the process really has.
  onLiveReply(id, error) {
    const { key, value } = this.liveReqs.get(id), s = this.chat.settings, a = this.chat.applied;
    this.liveReqs.delete(id);
    if (!error) a[key] = value;
    else {
      this.note(`Warning: ${SETTINGS[key].name} not applied: ${error}`);
      if ((s[key] ?? '') === value) { s[key] = a[key] ?? ''; this.post({ type: 'setting', key, value: s[key] }); }
    }
    saveChat(this.chat);
    if (key === 'model') this.postCache();
  }

  // Changes that need a new process (model, effort, thinking and permissions are applied live); the Send button shows "Send + Restart" for them.
  syncPending() {
    const a = this.chat.applied, changes = [];
    // toggling the global Claude/DeepSeek switch also needs a restart (different endpoint and model list)
    if (!!a.deepseek !== deepseekOn()) changes.push(`Provider: ${a.deepseek ? 'DeepSeek' : 'Claude'} -> ${deepseekOn() ? 'DeepSeek' : 'Claude'}`);
    if (deepseekOn() && this.appliedDsRev !== null && this.appliedDsRev !== dsEnvRev) changes.push('DeepSeek settings changed');
    if (this.appliedCacheRev !== null && this.appliedCacheRev !== cacheEnvRev) changes.push('Cache TTL / auto-compact settings changed');
    this.post({ type: 'pending', restart: !!this.proc && changes.length > 0, changes });
    return changes.length > 0;
  }

  // Resets an effort level the chat's model doesn't support; returns a note for the status line, or ''.
  checkEffort() {
    const { model, effort } = this.chat.settings, info = normalizeModel(model).info;
    if (!effort || !info || supportsEffort(info, effort)) return '';
    this.chat.settings.effort = '';
    this.post({ type: 'setting', key: 'effort', value: '' });
    this.live('effort');
    return `${info.displayName} doesn't support effort ${effort} - reset to default`;
  }

  push(msg) {
    msg.ts = Date.now();
    msg.ctx = this.ctxNow(); // context size when the message appeared, shown next to its age
    const idx = this.chat.messages.push(msg) - 1;
    this.upsert(idx);
    return idx;
  }

  ctxNow() { const c = this.chat.context; return c?.window ? { used: c.used, window: c.window } : undefined; }

  // Time to show beside a message: always for user, tool, /btw and rewind messages, for agent messages only after a silence (or at the chat start).
  stamp(idx) {
    const { messages } = this.chat, m = messages[idx], prev = messages[idx - 1];
    if (!m.ts) return 0;
    return m.role === 'user' || m.role === 'tool' || m.role === 'btw' || m.stamped || (m.role === 'assistant' && (!prev?.ts || m.ts - prev.ts > 1000)) ? m.ts : 0;
  }

  async upsert(idx, streaming = false) {
    const m = this.chat.messages[idx];
    if (!m) return;
    const seq = (this.renderSeq.get(idx) || 0) + 1;
    this.renderSeq.set(idx, seq);
    const html = await this.html(m.md, m.role, !streaming);
    if (this.renderSeq.get(idx) === seq) this.post({ type: 'upsert', idx, role: m.role, rewound: m.rewound, html, ts: this.stamp(idx), ctx: m.ctx });
  }

  // While text streams only the markdown is rendered; file links are added by the final render (cheaper: no path lookups per tick).
  scheduleUpsert(idx) {
    if (this.renderTimers.has(idx)) return;
    this.renderTimers.set(idx, setTimeout(() => {
      this.renderTimers.delete(idx);
      if (this.streamIdx === idx) this.upsert(idx, true); // after the final render a late tick must not replace it with an unlinked one
    }, 120));
  }

  setBusy(b) {
    this.busy = b;
    if (b) { clearTimeout(this.idleTimer); this.idleTimer = null; } // a request is going out: the cache is renewed, re-armed by noteCache()
    this.post({ type: 'busy', busy: b });
    clearInterval(this.ctxTimer);
    // this.ctxTimer = b ? setInterval(() => this.requestContext(), 5000) : null; // refresh the context bar while a turn runs
    if (b) {
      this.requestContext();
      this.ctxTimer = setInterval(() => this.requestContext(), 5000);
    } else {
      this.ctxTimer = null;
    }
  }

  requestContext() {
    this.proc?.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'ctx', request: { subtype: 'get_context_usage' } }) + '\n');
  }

  send(text) {
    text = text.trim();
    // Slash commands the CLI's print mode doesn't support are emulated here.
    const slash = text.match(/^\/(btw|fork|rewind|rename)\b\s*([\s\S]*)$/);
    if (slash?.[1] === 'rename') return slash[2].trim() ? this.rename(slash[2]) : this.note('Usage: /rename <name>');
    if (slash?.[1] === 'btw') return slash[2] ? this.btw(slash[2]) : this.note('Usage: /btw <question>');
    if (slash?.[1] === 'fork') return this.fork();
    if (slash?.[1] === 'rewind') return this.rewind();
    if (!text || this.busy) return;
    this.awRuns = 0;
    this.sendUser(text, this.awOn() && !this.awBriefed ? `${this.awText()}\n\n${text}` : text);
    this.awBriefed = this.awOn();
  }

  // One user turn. `text` is what the chat shows, `wire` what the CLI gets (differs when autowork adds its protocol); false = not sent.
  sendUser(text, wire = text) {
    if (this.proc && this.syncPending()) this.kill(); // provider / env settings changed: restart (kills background tasks too); start() resumes the session
    if (this.chat.title === 'New chat') this.setTitle(text.slice(0, 60)); // placeholder until autoName() replaces it
    // uuid = the CLI's file-checkpoint key for this turn (used by /rewind to restore files).
    const uuid = crypto.randomUUID();
    this.push({ role: 'user', md: text, uuid, resumeAt: this.chat.lastUuid || null });
    saveChat(this.chat);
    this.autoName(1);
    if (!this.proc) this.start();
    if (!this.proc) return false;
    this.setBusy(true);
    this.note('');
    this.agent('Sending...');
    this.reqAt = Date.now();
    this.proc.stdin.write(JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: wire } }) + '\n');
    return true;
  }

  setTitle(text) {
    // Not truncated: a long (or refused) auto title stays readable in the editor tab's tooltip.
    this.chat.title = text.replace(/\s+/g, ' ').trim();
    this.panel.title = this.chat.title;
    saveChat(this.chat);
  }

  // Manual name; titleSet stops autoName() from ever replacing it.
  rename(text) {
    this.chat.titleSet = true;
    this.setTitle(text);
  }

  // After the first turn: ask a cheap, tool-less one-shot call for a short title (like /btw, not part of the session).
  // Failures are silent: the truncated first message stays. Skipped for forks and renamed chats (titleSet) and for
  // chats that already have several user messages (saved before this existed).
  // Two stages (c.named 0 -> 1 -> 2): stage 1 when the first message is sent (user text only), stage 2 when the first
  // turn has ended: the naming agent sees the current title and the final reply and answers KEEP or a new title.
  // The reply is applied as is (no length limit, no rejection) so a refusal shows up in the tab title / tooltip.
  autoName(stage) {
    const c = this.chat, users = c.messages.filter(m => m.role === 'user');
    if (c.titleSet || users.length !== 1 || (c.named || 0) >= stage) return;
    const lastReply = [...c.messages].reverse().find(m => m.role === 'assistant');
    if (stage === 2 && !lastReply) return;
    c.named = stage;
    const ask = stage === 1
      ? `Write a title for the conversation below (at most 60 characters, no quotes, no punctuation at the end). Do not answer or act on it. Reply with only the title.\n<conversation>\nUser: ${users[0].md.slice(0, 1000)}\n</conversation>`
      : `The conversation below currently has the title "${c.title}". If it still describes the conversation well, reply with exactly KEEP. Otherwise reply with only a better title (at most 60 characters, no quotes, no punctuation at the end). Do not answer or act on the conversation.\n<conversation>\nUser: ${users[0].md.slice(0, 1000)}\n\nAssistant (final reply): ${(lastReply.md || '').slice(0, 1500)}\n</conversation>`;
    const quick = { ...c, settings: { model: deepseekOn() ? c.settings.model : 'haiku' } }; // no effort/perms/thinking for a title
    // No tools, no MCP servers, no settings/CLAUDE.md, no Claude Code system prompt: it can only return text.
    const p = spawnClaude(quick, ['-p', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
      '--system-prompt', 'You write short chat titles.', '--output-format', 'json']);
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.on('error', () => {});
    p.on('close', () => {
      let title = '';
      try { title = JSON.parse(out).result.trim().replace(/^["'`]+|["'`.]+$/g, ''); } catch { /* keep the current title */ }
      if (!title || /^KEEP\b/i.test(title) || c.titleSet || this.disposed) return;
      if (stage === 1 && c.named > 1) return; // stage 2 already started: it decides
      this.setTitle(title);
    });
    p.stdin.end(ask);
  }

  // Side question: a throwaway, tool-less fork of the session. Never touches the main conversation.
  btw(question) {
    const resume = this.resumeArgs(true);
    if (!resume) return this.push({ role: 'info', md: '> /btw needs an existing conversation - send a message first.' });
    const head = `**btw:** ${question}`, msg = { role: 'btw', md: `${head}\n\n_Thinking..._` };
    this.push(msg);
    const p = spawnClaude(this.chat, ['-p', ...resume, '--no-session-persistence', '--tools', '', '--output-format', 'json']);
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('error', e => { err = e.message; });
    p.on('close', () => {
      // Found by identity: a /rewind meanwhile may have removed it or shifted the indexes.
      const idx = this.chat.messages.indexOf(msg);
      if (idx < 0 || this.disposed) return;
      let answer;
      try { answer = JSON.parse(out).result; } catch { answer = `/btw failed\n\n${fence('', (err || out).trim() || '(no output)')}`; }
      msg.md = `${head}\n\n${answer}`;
      this.upsert(idx);
      saveChat(this.chat);
    });
    p.stdin.end(`(Side question - answer briefly from the conversation so far; do not use tools.)\n\n${question}`);
  }

  // Rewind: drop a user message and everything after it. The CLI session is resumed (as a fork) only up to the
  // last assistant message before it. Files changed by Edit/Write since that message are restored through the
  // CLI's file checkpoints (changes made via Bash are not tracked).
  async rewind(at) { // at = message index (message buttons); otherwise ask
    if (this.busy) return this.note('Wait for the current turn to finish before rewinding');
    const users = this.chat.messages.map((m, idx) => ({ m, idx })).filter(x => x.m.role === 'user' && !x.m.rewound);
    if (!users.length) return this.note('Nothing to rewind');
    const pick = at !== undefined ? { idx: at } : await vscode.window.showQuickPick(users.reverse().map(({ m, idx }) => ({
      label: m.md.replace(/\s+/g, ' ').slice(0, 80),
      description: m.resumeAt === undefined ? 'cannot rewind (saved before /rewind support)' : '',
      idx,
    })), { placeHolder: 'Rewind the conversation and Claude\'s file edits (Edit/Write) to just before this message' });
    if (!pick || this.busy) return;
    const target = this.chat.messages[pick.idx];
    if (target?.role !== 'user' || target.rewound) return;
    if (target.resumeAt === undefined) return this.note('This message predates /rewind support');
    this.kill();
    const sid = this.chat.sessionId || this.chat.forkFrom;
    let files = 'Files were not restored (message saved before file rewind support).';
    if (target.uuid && sid) {
      this.note('Restoring files...');
      this.restoring = true; // Stop is ignored meanwhile: unlocking the UI here would allow sending mid-rewind
      this.setBusy(true);
      try {
        const r = await controlRequest(this.chat, ['--resume', sid], { subtype: 'rewind_files', user_message_id: target.uuid });
        files = r.error ? `Warning: files partly restored: ${r.error}` : 'Files edited since then were restored.';
      } catch (e) {
        files = `Warning: files were not restored: ${e.message}`;
      }
      this.restoring = false;
      this.setBusy(false);
      this.note('');
      if (this.disposed) return; // tab closed (or chat deleted) meanwhile
    }
    this.chat.messages.slice(pick.idx).forEach(m => { m.rewound = true; }); // kept for the record, no longer part of the session
    this.push({ role: 'info', stamped: true, md: `> Rewound to before: "${target.md.replace(/\s+/g, ' ').slice(0, 60)}"\n>\n> ${files}` }); // stamped: shows time + context like other messages
    this.chat.lastUuid = target.resumeAt;
    this.chat.sessionId = null;
    this.chat.forkFrom = target.resumeAt ? sid : null;
    this.chat.resumeAt = target.resumeAt;
    this.chat.context = null;
    this.tools.clear();
    this.streamIdx = null;
    saveChat(this.chat);
    await this.onMessage({ type: 'ready' });
    this.post({ type: 'prefill', text: target.md });
  }

  // Fork: new chat tab whose first turn resumes this session with --fork-session.
  // With `at` (a user message index), forks from just before that message instead of the end.
  fork(at) {
    if (this.busy) return this.note('Wait for the current turn to finish before forking');
    const c = this.chat, target = c.messages[at];
    if (at !== undefined && (target?.role !== 'user' || target.resumeAt === undefined)) return this.note('Cannot fork from this message');
    if (at === undefined && !this.resumeArgs()) return this.push({ role: 'info', md: '> /fork needs an existing conversation - send a message first.' });
    saveChat(c);
    const sid = c.sessionId || c.forkFrom;
    const f = Object.assign(newChat(), {
      title: `Fork: ${c.title}`.slice(0, 70),
      titleSet: true,
      cwd: c.cwd,
      settings: { ...c.settings },
      context: at === undefined && c.context ? { ...c.context } : null,
      // Not sent anything yet (fresh fork / after a rewind)? Then fork from the same point this chat would.
      ...at !== undefined
        ? { forkFrom: target.resumeAt ? sid : null, resumeAt: target.resumeAt, lastUuid: target.resumeAt }
        : { forkFrom: sid, resumeAt: c.sessionId ? null : c.resumeAt, lastUuid: c.lastUuid },
      messages: [...JSON.parse(JSON.stringify(at === undefined ? c.messages : c.messages.slice(0, at))), { role: 'info', md: `> Forked from "${c.title}"` }],
    });
    saveChat(f);
    ChatSession.open(f);
  }

  // Where this chat's conversation continues from: its own session, or (before its first turn) the session it was
  // forked/rewound from, up to resumeAt. null = new conversation. fork=true never writes to an existing session.
  resumeArgs(fork = false) {
    const c = this.chat;
    if (c.sessionId) return ['--resume', c.sessionId, ...(fork ? ['--fork-session'] : [])];
    if (!c.forkFrom) return null;
    return ['--resume', c.forkFrom, '--fork-session', ...(c.resumeAt ? ['--resume-session-at', c.resumeAt] : [])];
  }

  start() {
    this.chat.applied = { ...this.chat.settings, deepseek: deepseekOn() };
    this.appliedDsRev = dsEnvRev;
    this.appliedCacheRev = cacheEnvRev;
    // stdio: permission prompts arrive as can_use_tool requests (see askPermission). --allow-dangerously-skip-permissions
    // only makes a live switch to bypass possible; it does not enable bypass.
    const extra = (cfg().get('extraPrompt') || '').trim();
    const p = spawnClaude(this.chat, [...STREAM_ARGS, '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--allow-dangerously-skip-permissions', '--disallowed-tools', 'AskUserQuestion', ...(extra ? ['--append-system-prompt', extra] : []), ...(this.resumeArgs() || [])]);
    this.proc = p;
    this.syncPending();
    const cmd = cfg().get('useWsl') ? 'wsl.exe' : cfg().get('claudePath') || 'claude';
    let errTail = '';
    onJsonLines(p.stdout, ev => { try { this.handle(ev); } catch (e) { console.error('[claude-lite]', e); } });
    p.stderr.on('data', d => { errTail = (errTail + d).slice(-3000); });
    p.on('error', err => {
      if (this.proc !== p) return;
      this.proc = null;
      this.syncPending();
      this.push({ role: 'info', md: `> **Error:** Failed to start \`${cmd}\`: ${err.message}` });
      this.agent(`Error: failed to start ${cmd}`);
      this.setBusy(false);
    });
    // 'close' (not 'exit'): fires only after stdout is drained, so a final result event is handled first.
    p.on('close', code => {
      if (this.proc !== p) return; // intentional kill
      this.proc = null;
      this.bg = [];
      this.liveReqs.clear();
      this.clearAsks();
      this.syncPending();
      this.awCompacting = false;
      if (this.busy) {
        this.push({ role: 'info', md: `> **Error:** claude exited (code ${code})\n\n${fence('', errTail.trim() || '(no stderr)')}` });
        this.agent(`Error: claude exited (code ${code})`);
        this.setBusy(false);
        saveChat(this.chat);
      }
    });
  }

  kill() {
    const p = this.proc;
    this.proc = null;
    clearTimeout(this.idleTimer); this.idleTimer = null; this.idleCompacting = false;
    this.awCompacting = false;
    this.bg = [];
    this.running.clear();
    this.liveReqs.clear();
    this.clearAsks();
    if (p) try { p.kill(); } catch { /* already gone */ }
    this.syncPending();
  }

  stop() {
    if (!this.busy || this.restoring) return;
    if (!this.proc) return this.setBusy(false); // nothing left to interrupt - never leave the UI locked
    this.interrupted = true;
    this.agent('Stopping...');
    this.proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: `int_${Date.now()}`, request: { subtype: 'interrupt' } }) + '\n');
    const p = this.proc;
    setTimeout(() => { // hard fallback if the interrupt is ignored
      if (this.busy && this.proc === p) {
        this.kill();
        this.interrupted = false;
        this.push({ role: 'info', md: '> Stopped' });
        this.agent('Stopped');
        this.setBusy(false);
        saveChat(this.chat);
      }
    }, 3000);
  }

  handle(ev) {
    if (ev.parent_tool_use_id) return this.onSubagent(ev); // status line only - keep the main transcript clean
    // The CLI also starts turns by itself (when a background task finishes): show those as running too.
    if (!this.busy && !this.restoring && (ev.type === 'stream_event' || ev.type === 'assistant' || (ev.type === 'system' && ev.subtype === 'init'))) {
      this.setBusy(true);
      this.agent(this.resumeNote ? `${this.resumeNote} - Claude is continuing...` : 'Claude is continuing on its own...');
      this.resumeNote = '';
    }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') { this.chat.sessionId = ev.session_id; this.agent('Waiting for Claude...'); }
        else if (ev.subtype === 'status') this.agent(ev.status === 'compacting' ? 'Compacting conversation...' : !ev.status || ev.status === 'requesting' ? 'Waiting for Claude...' : `${ev.status}...`);
        else if (ev.subtype === 'compact_boundary') {
          const m = ev.compact_metadata || {};
          const pre = Number(m.pre_tokens) > 0 ? ` (was ${Math.round(m.pre_tokens / 1000)}k tokens)` : '';
          this.push({ role: 'info', md: `> Context compacted${this.awCompacting ? ' by autowork' : this.idleCompacting ? ' while idle, before the prompt cache expired' : m.trigger === 'auto' ? ' automatically' : m.trigger === 'manual' ? ' (manual)' : ''}${pre}` });
          this.awNudged = 0; // usage dropped: the nudges start over
          for (const c of Object.values(this.chat.caches || {})) c.until = 0; // the old prefix is gone (for every model): cold until the next response
          this.postCache();
        }
        else if (ev.subtype === 'api_retry') {
          const why = ev.error_status ? `${ev.error_status} ${ev.error || ''}` : (ev.error || 'no response');
          this.agent(`API error (${String(why).trim()}) - retry ${ev.attempt}/${ev.max_retries} in ${Math.round((ev.retry_delay_ms || 0) / 1000)}s - Stop to give up`);
        }
        else if (ev.subtype === 'background_tasks_changed') {
          this.bg = ev.tasks || [];
          if (!this.busy && this.bg.length) this.agent(`Idle | ${this.bgText()}`);
        }
        else if (ev.subtype === 'task_notification' && ev.summary) {
          this.resumeNote = ev.summary; // shown when the turn it triggers starts
          if (!this.busy) this.agent(ev.summary);
        }
        break;
      case 'rate_limit_event': {
        const w = ev.rate_limit_info?.unifiedWindows;
        if (w) { globalState?.update('usage', w); showUsage(w); }
        break;
      }
      case 'control_response': {
        const { request_id: id, subtype, error } = ev.response || {};
        if (id === 'ctx') this.onContextUsage(ev.response.response);
        else if (this.liveReqs.has(id)) this.onLiveReply(id, subtype === 'success' ? '' : error || 'refused');
        break;
      }
      case 'control_request':
        if (ev.request?.subtype === 'can_use_tool') this.askPermission(ev);
        break;
      case 'control_cancel_request': this.dropAsk(ev.request_id); break;
      case 'stream_event': this.onStream(ev.event); break;
      case 'assistant':
        if (ev.uuid) this.chat.lastUuid = ev.uuid;
        this.onAssistant(ev.message);
        break;
      case 'user': this.onToolResults(ev.message); break;
      case 'result':
        try { this.onResult(ev); } finally { if (this.busy) this.setBusy(false); } // the turn is over no matter what
        break;
    }
  }

  onStream(e) {
    switch (e.type) {
      case 'message_start': this.reqAt ??= Date.now(); this.reqModel = this.chat.applied.model ?? ''; this.setUsage(e.message.usage); break; // turns the CLI starts itself have no earlier mark
      case 'message_delta': this.setUsage(e.usage); break;
      case 'content_block_start': {
        const b = e.content_block;
        if (b.type === 'text') { this.streamIdx = this.push({ role: 'assistant', md: '' }); this.agent('Writing response...'); }
        else if (b.type === 'thinking') this.agent('Thinking...');
        else if (b.type === 'tool_use') this.agent(`Preparing ${b.name}...`); // its input is still streaming
        break;
      }
      case 'content_block_delta':
        if (e.delta.type === 'text_delta' && this.streamIdx != null) {
          this.chat.messages[this.streamIdx].md += e.delta.text;
          this.scheduleUpsert(this.streamIdx);
        }
        break;
    }
  }

  onAssistant(msg) {
    for (const b of msg.content || []) {
      if (b.type === 'text') {
        if (this.streamIdx != null) {
          this.chat.messages[this.streamIdx].md = b.text;
          this.chat.messages[this.streamIdx].ctx = this.ctxNow(); // includes this response now
          this.upsert(this.streamIdx);
          this.streamIdx = null;
        } else this.push({ role: 'assistant', md: b.text });
      } else if (b.type === 'tool_use') {
        const started = Date.now();
        const file = b.input?.file_path || b.input?.notebook_path; // remembered for link resolution, see touchedFiles()
        const i = b.input || {}, edit = i.old_string != null && i.new_string != null ? { old: String(i.old_string), new: String(i.new_string) } : null; // full text for "Open diff"
        this.tools.set(b.id, { idx: this.push({ role: 'tool', md: toolMd(b, null, false, started), ...(file && { file }), ...(edit && { edit }) }), block: b, started });
        this.running.set(b.id, toolLabel(b));
      }
    }
    if ((msg.content || []).some(b => b.type === 'tool_use')) this.showRunning();
    this.noteCache(msg.usage);
    this.requestContext();
  }

  // Prompt cache: each request that reads or writes it renews the TTL, counted from when the request was SENT (user turn written,
  // tool results received, or message_start as a fallback), not from the end of the response (that overestimates by the generation time).
  // The CLI reports no expiry time; the TTL is the 5m/1h bucket of the latest cache write (reads alone keep the previous TTL).
  noteCache(u) {
    const sent = this.reqAt ?? Date.now();
    this.reqAt = undefined;
    if (!u || !(u.cache_read_input_tokens || u.cache_creation_input_tokens)) return;
    const w = u.cache_creation || {};
    const model = this.reqModel ?? this.chat.applied.model ?? '', caches = this.chat.caches ??= {}; // a prompt cache belongs to the one model that wrote it
    const ttl = w.ephemeral_1h_input_tokens ? 3600e3 : w.ephemeral_5m_input_tokens ? 300e3 : caches[model]?.ttl;
    if (!ttl) return;
    caches[model] = { ttl, until: sent + ttl };
    this.postCache();
    this.armIdleCompact(model, sent, ttl);
  }

  // Idle compaction, same rule as the CLI's own (which only arms for attended entrypoints): shortly before a 1h cache goes cold,
  // compact a big context while the cache still makes the summary request cheap. Fires at 0.9 x TTL after the last request was sent.
  armIdleCompact(model, sent, ttl) {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (ttl !== 3600e3 || !this.proc || !cfg().get('idleCompact')) return;
    const at = sent + 0.9 * ttl;
    const until = sent + ttl;
    this.idleTimer = setTimeout(() => this.idleCompact(model, at, until), Math.max(0, at - Date.now()));
  }

  idleCompact(model, at, until) {
    this.idleTimer = null;
    const late = Date.now() - at, used = this.chat.context?.used || 0, min = Math.max(100000, Number(cfg().get('idleCompactMinTokens')) || 200000);
    // Safety checks; the first failing one wins. "late": the timer fired after a sleep/suspend, so the cache may be cold already
    // (compacting a cold context costs a full-price request) - the CLI uses the same 60 s limit.
    const skip = !this.proc || this.disposed || !cfg().get('idleCompact') ? 'off'
      : late > 60_000 ? `timer fired ${Math.round(late / 60000)} min late (computer asleep?), cache probably cold`
      : this.busy || this.asks.size || this.restoring ? 'busy'
      : model !== (this.chat.applied.model ?? '') ? 'model changed, the cache belongs to the old model (compacting on the new one is a full-price request)'
      : this.chat.caches?.[model]?.until !== until ? 'busy' // a newer request renewed the cache
      : used < min ? 'small'
      : planHot() ? 'near the plan limit'
      : null;
    if (skip) {
      if (skip.length > 10) this.note(`Idle compaction skipped: ${skip}`);
      return;
    }
    this.idleCompacting = true;
    this.startTurn('Compacting while idle, before the prompt cache expires...', '/compact');
  }

  // ---------- autowork (global toggle): the agent compacts itself at clean points and continues ----------
  // Protocol: when the context is getting large and work is left, the agent ends its message with AW_MARKER; the extension then
  // compacts and sends a continue message. Nudges (claudeLite.autoworkNudges) ask for that as the context grows; the hard limit
  // is the CLI's own auto-compact (autoCompactPercent). A turn without the marker is simply finished. The agent reads its context
  // usage from a small file (postContext -> writeAwUsage). Everything travels in user turns (not --append-system-prompt), so
  // switching it on or off never restarts the process.

  awOn() { return !!cfg().get('autowork'); }

  awText() {
    return [
      'AUTOWORK MODE. The chat UI keeps your context small by compacting it at clean stopping points.',
      `Your live context usage is in a file; read it between steps with: cat "${this.awPath()}"`,
      'When the context is getting large and work is left, finish the current step and end your final message with this exact marker on its own last line:',
      AW_MARKER,
      'Right before it, write a short handoff: what is done, what is next, key files and decisions. The UI then compacts the conversation and sends a continue message. If the work is done, or you need the user\'s input, end WITHOUT the marker. Do not use the marker otherwise.',
    ].join('\n\n');
  }

  // The path as the agent's shell sees it (WSL mode: /mnt/c/...).
  awPath() {
    const f = this.awFile.replace(/\\/g, '/'), m = /^([a-z]):\/(.*)$/i.exec(f);
    return cfg().get('useWsl') && m ? `/mnt/${m[1].toLowerCase()}/${m[2]}` : f;
  }

  writeAwUsage() {
    if (!this.awOn()) return;
    const c = this.chat.context, hard = hardLimit();
    const text = `Context usage: ${c ? `${Math.round((100 * c.used) / c.window)}% (${c.used.toLocaleString('en-US')} of ${c.window.toLocaleString('en-US')} tokens)` : 'not known yet'}. `
      + `Reminders at ${awNudges().map(n => n + '%').join(', ') || 'none'}${hard ? `; the CLI force-compacts at ${hard}%` : ''}.\n`;
    if (text === this.awLast) return;
    this.awLast = text;
    try { fs.writeFileSync(this.awFile, text); } catch { /* the agent then reads an old or missing file; not fatal */ }
  }

  // With every usage update while the agent works: once usage passes the next nudge percentage, send a reminder. It is a user
  // turn, which the CLI delivers between tool calls (no interrupt).
  awCheck() {
    if (!this.awOn() || !this.busy || !this.proc || this.awCompacting || this.interrupted || !this.chat.context?.window) return;
    const { used, window } = this.chat.context, p = (100 * used) / window, nudges = awNudges(), due = nudges.filter(n => p >= n).length;
    if (due <= this.awNudged) return;
    this.awNudged = due;
    const hard = hardLimit();
    const text = `AUTOWORK: context is at ${Math.round(p)}%${hard ? ` (the CLI force-compacts at ${hard}%)` : ''}. If work is left, finish the current step, write a short handoff and end your message with ${AW_MARKER} on its own last line. If you are done, just finish normally.`;
    this.push({ role: 'info', md: `> Autowork reminder ${due}/${nudges.length} sent to the agent:\n>\n> ${text}` });
    this.proc.stdin.write(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content: text } }) + '\n');
  }

  // After every result: finish our compaction -> continue, or look for the marker -> compact.
  autoworkNext(interrupted, failed) {
    const compacting = this.awCompacting, max = Number(cfg().get('autoworkMaxRounds')) || 10;
    this.awCompacting = false;
    if (!this.awOn() || interrupted || failed || !this.proc || this.disposed || this.restoring) return;
    const ask = this.chat.messages.findLast(m => m.role === 'user' && !m.rewound)?.md.slice(0, 2000) ?? ''; // the task: the user's last message
    if (compacting) {
      this.push({ role: 'info', md: `> Autowork: continuing (${this.awRuns}/${max})` });
      return this.startTurn('Autowork: continuing...', `${this.awText()}\n\nThe conversation was just compacted. Continue from where you left off (the summary may have lost detail, so re-check files if unsure). The user's last message was:\n\n${ask}`);
    }
    const idx = this.chat.messages.length - 1, last = this.chat.messages[idx];
    const m = last?.role === 'assistant' && /\s*\[\[compact\+continue\]\]\s*$/.exec(last.md);
    if (!m) return;
    last.md = last.md.slice(0, m.index).trimEnd(); // the marker is protocol, not content
    this.upsert(idx);
    if (this.awRuns >= max) return this.push({ role: 'info', md: `> Autowork: ${max} compact + continue rounds without a message from you, stopping (send a message to go on)` });
    if (planHot()) return this.push({ role: 'info', md: '> Autowork: near the plan limit, not continuing' });
    this.awRuns++;
    this.awCompacting = true;
    this.startTurn('Autowork: compacting...', `/compact Keep what is done, what is next, key files and decisions, and the user's last message: ${ask}`);
  }

  // The global toggle or its settings changed: tell the page, and keep the usage file in step.
  syncAutowork() {
    this.post({ type: 'autowork', on: this.awOn() });
    if (this.awOn()) return this.writeAwUsage();
    this.awBriefed = false;
    this.awLast = '';
    try { fs.unlinkSync(this.awFile); } catch { /* never written */ }
  }

  // A turn the extension starts by itself (idle compaction, autowork): no user bubble.
  startTurn(status, content) {
    this.setBusy(true);
    this.agent(status);
    this.reqAt = Date.now();
    this.proc.stdin.write(JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), message: { role: 'user', content } }) + '\n');
  }

  // Durations (the webview clock can differ), null = unknown: the selected model's cache, and the longest-lived cache of any other
  // model (the webview warns that switching to a model without a warm cache gives up that one).
  postCache() {
    const now = Date.now(), sel = this.chat.settings.model || '', all = Object.entries(this.chat.caches || {});
    const c = this.chat.caches?.[sel], other = Math.max(0, ...all.filter(([m]) => m !== sel).map(([, o]) => o.until - now));
    this.post({ type: 'cache', msLeft: c ? c.until - now : null, ttl: c?.ttl || null, otherLeft: other || null });
  }

  // Status for the tools still waiting for a result; none left = Claude is on the next request.
  showRunning() {
    const l = [...this.running.values()];
    this.agent(!l.length ? 'Waiting for Claude...' : l.length === 1 ? `Running ${l[0]}` : `Running ${l.length} tools: ${l.join(', ')}`);
  }

  // Subagent events only update the status line, e.g. 'Agent "Find tests": running Grep: describe'.
  onSubagent(ev) {
    if (ev.type !== 'assistant') return;
    const who = this.tools.get(ev.parent_tool_use_id)?.block.input?.description || 'subagent';
    const tool = (ev.message.content || []).filter(b => b.type === 'tool_use').pop();
    this.agent(`Agent "${who}": ${tool ? 'running ' + toolLabel(tool) : 'thinking...'}`);
  }

  bgText() {
    const n = this.bg.length;
    // The fixed sentence comes first so it stays visible on the one-line status; the (possibly very long) task commands follow, shortened in the middle. Click the line to see everything.
    const mid = (s, max = 80) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length <= max ? s : s.slice(0, Math.ceil(max / 2) - 2) + ' ... ' + s.slice(-Math.floor(max / 2) + 2); };
    return `${n} background task${n > 1 ? 's' : ''} running, Claude continues when ${n > 1 ? 'they finish' : 'it finishes'}: ${this.bg.map(t => mid(t.description || t.task_type)).join(' | ')}`;
  }

  onToolResults(msg) {
    if (!Array.isArray(msg.content)) return;
    this.reqAt = Date.now(); // the CLI sends the next request right after the tool results
    for (const b of msg.content) {
      const t = b.type === 'tool_result' && this.tools.get(b.tool_use_id);
      if (!t) continue;
      if (this.running.delete(b.tool_use_id) && this.busy) this.showRunning();
      this.chat.messages[t.idx].md = toolMd(t.block, resultText(b.content), b.is_error, t.started, Date.now());
      this.upsert(t.idx);
    }
  }

  onResult(ev) {
    this.requestContext();
    this.idleCompacting = false;
    const interrupted = this.interrupted, failed = !interrupted && (ev.is_error || (ev.subtype && ev.subtype !== 'success'));
    if (interrupted) {
      this.interrupted = false;
      this.push({ role: 'info', md: '> Interrupted' });
    } else if (failed) {
      this.push({ role: 'info', md: `> **Error:** ${ev.subtype}: ${ev.result || (ev.errors || []).join('; ') || 'error'}` });
    }
    this.clearAsks();
    this.agent(interrupted ? 'Interrupted' : [failed ? `Error (${ev.subtype || 'error'})` : 'Done',
      `${ev.num_turns ?? '?'} turns`, this.bg.length && this.bgText()].filter(Boolean).join(' | '),
      interrupted ? '' : `${((ev.duration_ms || 0) / 1000).toFixed(1)}s`);
    this.running.clear();
    if (this.streamIdx != null) this.upsert(this.streamIdx); // a stream cut off before the final message: render it once more, with links
    this.streamIdx = null;
    this.setBusy(false);
    saveChat(this.chat);
    if (!interrupted && !failed) this.autoName(2);
    this.autoworkNext(interrupted, failed);
  }

  // ---------- permission prompts: the CLI asks (can_use_tool), the webview shows a card, answer() replies ----------

  askPermission({ request_id: id, request: r }) {
    if (r.tool_name === 'AskUserQuestion') return this.respond(id, { behavior: 'deny', message: 'Questions are not supported in this chat UI. Decide yourself or ask in plain text.' });
    this.asks.set(id, r);
    this.agent(`Waiting for permission: ${toolLabel({ name: r.tool_name, input: r.input })}`);
    this.post({ type: 'ask', ...this.askCard(id) });
  }

  askCard(id) {
    const r = this.asks.get(id);
    return { id, title: toolLabel({ name: r.tool_name, input: r.input }), detail: askDetail(r.tool_name, r.input), canAlways: !!this.rules(r).length };
  }

  // "Always allow" saves only the tool rules; the other suggestions (mode, directories) are broader than what the user is approving.
  rules(r) { return (r.permission_suggestions || []).filter(s => s.type === 'addRules'); }

  answer(id, decision) {
    const r = this.asks.get(id);
    if (!r) return;
    this.dropAsk(id);
    this.respond(id, decision === 'deny' ? { behavior: 'deny', message: 'The user denied this action' }
      : { behavior: 'allow', updatedInput: r.input, ...(decision === 'always' && { updatedPermissions: this.rules(r) }) });
  }

  respond(id, response) {
    this.proc?.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response } }) + '\n');
  }

  dropAsk(id) {
    if (!this.asks.delete(id)) return;
    this.post({ type: 'askGone', id });
    if (this.busy) this.showRunning();
  }

  clearAsks() {
    for (const id of [...this.asks.keys()]) this.dropAsk(id);
  }

  // Live estimate while streaming; needs a known window (the CLI's exact numbers arrive via onContextUsage after each turn).
  setUsage(u) {
    const c = this.chat.context;
    if (!u || !c) return;
    const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
    this.chat.context = { ...c, used };
    this.postContext();
  }

  // Response to the get_context_usage request sent after each turn: exact token count and window from the CLI.
  onContextUsage(r) {
    if (!r?.maxTokens) return;
    this.chat.context = { used: r.totalTokens, window: r.maxTokens, model: r.model };
    this.postContext();
    saveChat(this.chat);
  }

  postContext() {
    if (this.chat.context) this.post({ type: 'ctx', ...this.chat.context });
    this.writeAwUsage();
    this.awCheck();
    this.updateStatusBar();
  }

  updateStatusBar() {
    if (ChatSession.active !== this) return;
    const c = this.chat.context;
    statusItem.text = c ? `ctx ${Math.round((100 * c.used) / c.window)}%` : 'ctx -';
    statusItem.tooltip = c ? `${c.used.toLocaleString()} / ${c.window.toLocaleString()} tokens` : 'Claude Lite';
    statusItem.show();
  }
}

// ---------- commands ----------

function openTranscript(chat) {
  saveChat(chat);
  vscode.window.showTextDocument(vscode.Uri.file(chatFile(chat.id, 'md')), { viewColumn: vscode.ViewColumn.Beside, preview: false });
}

function moveChat(id, from, to) {
  for (const ext of ['json', 'md']) {
    const src = path.join(from, `${id}.${ext}`);
    if (fs.existsSync(src)) fs.renameSync(src, path.join(to, `${id}.${ext}`));
  }
}

// Chat picker with per-row archive/delete buttons and a title-bar toggle for the archive.
function pickChat() {
  const icon = (id, tooltip) => ({ iconPath: new vscode.ThemeIcon(id), tooltip });
  const B = { archive: icon('archive', 'Archive'), unarchive: icon('reply', 'Unarchive'), del: icon('trash', 'Delete permanently') };
  const qp = vscode.window.createQuickPick();
  qp.matchOnDescription = qp.matchOnDetail = true;
  let archived = false, confirming = false;
  const refresh = () => {
    const dir = archived ? archiveDir() : chatsDir();
    qp.title = archived ? 'Archived chats' : 'Chats';
    qp.placeholder = archived ? 'Select to unarchive and open' : 'Open a saved chat';
    qp.buttons = [archived ? icon('list-flat', 'Show active chats') : icon('archive', 'Show archived chats')];
    qp.items = listChats(dir).map(c => ({
      label: c.title,
      description: `${new Date(c.updated).toLocaleString()} | ${path.basename(c.cwd)}`,
      detail: `${c.messages.length} messages | ${c.settings.model || 'default model'}`,
      id: c.id,
      buttons: archived ? [B.unarchive, B.del] : [B.archive, B.del],
    }));
  };
  // An open tab would re-save the chat, so close it before moving/deleting.
  const closeTab = id => ChatSession.sessions.get(id)?.panel.dispose();
  qp.onDidTriggerButton(() => { archived = !archived; refresh(); });
  qp.onDidTriggerItemButton(async ({ item, button }) => {
    const dir = archived ? archiveDir() : chatsDir();
    if (button === B.del) {
      confirming = true; // the modal steals focus and can hide the picker; keep it alive and re-show it below
      const ok = await vscode.window.showWarningMessage(`Delete "${item.label}"? This cannot be undone.`, { modal: true }, 'Delete');
      confirming = false;
      if (ok) {
        closeTab(item.id);
        for (const ext of ['json', 'md']) fs.rmSync(path.join(dir, `${item.id}.${ext}`), { force: true });
      }
      qp.show();
    } else {
      closeTab(item.id);
      archived ? moveChat(item.id, archiveDir(), chatsDir()) : moveChat(item.id, chatsDir(), archiveDir());
    }
    refresh();
  });
  qp.onDidAccept(() => {
    const pick = qp.selectedItems[0];
    if (!pick) return;
    if (archived) moveChat(pick.id, archiveDir(), chatsDir());
    qp.hide();
    ChatSession.open(loadChat(pick.id));
  });
  qp.onDidHide(() => { if (!confirming) qp.dispose(); });
  refresh();
  qp.show();
}

async function searchChats() {
  const q = await vscode.window.showInputBox({ prompt: 'Search text in all saved chats' });
  if (!q) return;
  const needle = q.toLowerCase(), items = [];
  for (const c of listChats()) {
    let text;
    try { text = fs.readFileSync(chatFile(c.id, 'md'), 'utf8'); } catch { continue; }
    const hits = text.split('\n').filter(l => l.toLowerCase().includes(needle));
    if (hits.length) items.push({ label: c.title, description: `${hits.length} hits | ${new Date(c.updated).toLocaleDateString()}`, detail: hits[0].trim().slice(0, 200), id: c.id });
  }
  if (!items.length) return vscode.window.showInformationMessage(`No chats contain "${q}"`);
  const pick = await vscode.window.showQuickPick(items, { placeHolder: `Chats containing "${q}"`, matchOnDetail: true });
  if (pick) ChatSession.open(loadChat(pick.id));
}

// ---------- provider switch: flipping claudeLite.deepseek.enabled re-points every open chat ----------

let providerOn = null; // last value of claudeLite.deepseek.enabled we acted on

function switchProvider() {
  for (const s of ChatSession.sessions.values()) {
    s.chat.settings.model = providerDefaultModel();
    saveChat(s.chat); // not posted yet: normalizeChats() sends the normalized value once the new model list is in
    s.post({ type: 'deepseek', on: deepseekOn() });
    s.note(`${deepseekOn() ? 'DeepSeek' : 'Claude'} mode: model set to ${label(s.chat.settings.model) || 'default'} (restarts on next send)`);
    s.syncPending();
  }
}

function activate(context) {
  providerOn = deepseekOn();
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'claudeLite.openChat';
  usageItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  usageItem.command = 'claudeLite.openChat';
  globalState = context.globalState;
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('claudelite-diff', diffProvider));
  showUsage(globalState.get('usage'));
  fetchModels(); // fetched fresh on every VS Code start (no tokens used); validates defaults when done
  checkForUpdate(); // compares `claude --version` with the npm registry; never installs on its own
  context.subscriptions.push(vscode.window.onDidCloseTerminal(t => {
    if (t === loginTerm) { loginTerm = undefined; fetchModels(); } // login finished (or abandoned): re-check and reload models
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    if (['defaultModel', 'defaultEffort', 'defaultThinking', 'defaultPermissionMode'].some(k => e.affectsConfiguration(`claudeLite.${k}`))) warnDefaults();
    if (['autowork', 'autoworkNudges', 'autoCompactPercent'].some(k => e.affectsConfiguration(`claudeLite.${k}`))) for (const s of ChatSession.sessions.values()) s.syncAutowork();
    if (['cacheTtl', 'autoCompactPercent'].some(k => e.affectsConfiguration(`claudeLite.${k}`))) {
      cacheEnvRev++;
      for (const s of ChatSession.sessions.values()) s.syncPending();
    }
    if (!e.affectsConfiguration('claudeLite.deepseek')) return;
    // Endpoint/token/window: running processes hold the old values, so flag them for a restart (never a refetch:
    // typing a token would otherwise spawn a claude process per keystroke).
    if (['baseUrl', 'authToken', 'autoCompactWindow'].some(k => e.affectsConfiguration(`claudeLite.deepseek.${k}`))) dsEnvRev++;
    if (e.affectsConfiguration('claudeLite.deepseek.enabled') && deepseekOn() !== providerOn) {
      providerOn = deepseekOn();
      switchProvider(); // re-points every chat and syncs it
    } else {
      for (const s of ChatSession.sessions.values()) s.syncPending();
    }
    if (e.affectsConfiguration('claudeLite.deepseek.enabled') || e.affectsConfiguration('claudeLite.deepseek.models')) fetchModels();
  }));
  const ticker = setInterval(() => showUsage(), 60_000); // keep "resets in" current
  context.subscriptions.push(
    statusItem, usageItem, { dispose: () => clearInterval(ticker) },
    vscode.commands.registerCommand('claudeLite.newChat', () => ChatSession.open(newChat())),
    vscode.commands.registerCommand('claudeLite.openChat', pickChat),
    vscode.commands.registerCommand('claudeLite.login', runLogin),
    vscode.commands.registerCommand('claudeLite.refreshModels', async () => {
      const list = await fetchModels();
      if (list) vscode.window.showInformationMessage(`Claude Lite: ${list.length} models loaded`);
      else vscode.window.showErrorMessage(`Claude Lite: could not fetch the model list - ${models.error}`);
    }),
    vscode.commands.registerCommand('claudeLite.searchChats', searchChats),
    vscode.commands.registerCommand('claudeLite.openTranscript', () => {
      if (ChatSession.active) openTranscript(ChatSession.active.chat);
      else vscode.window.showInformationMessage('No active Claude Lite chat.');
    }),
    vscode.commands.registerCommand('claudeLite.renameChat', async () => {
      const s = ChatSession.active;
      if (!s) return vscode.window.showInformationMessage('No active Claude Lite chat.');
      const v = await vscode.window.showInputBox({ prompt: 'Chat name', value: s.chat.title });
      if (v?.trim()) s.rename(v);
    }),
    vscode.commands.registerCommand('claudeLite.openChatsFolder', () =>
      vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(chatsDir()))),
    vscode.window.registerWebviewPanelSerializer('claudeLite.chat', {
      async deserializeWebviewPanel(panel, state) {
        try { ChatSession.open(loadChat(state.chatId), panel); } catch { panel.dispose(); }
      },
    }),
  );
  return { extendMarkdownIt };
}

function deactivate() {
  for (const s of ChatSession.sessions.values()) s.kill();
}

// ---------- webview ----------
// The page lives in media/ (html + css + js); only the resource URIs are filled in here.
const mediaDir = () => vscode.Uri.file(path.join(__dirname, 'media'));
// VS Code's own KaTeX stylesheet + fonts (built-in markdown-math extension), the same ones the built-in preview uses.
// markdown.api.render emits KaTeX HTML + MathML; without this css the MathML copy shows as a second, garbled formula.
const katexDir = () => {
  const ext = vscode.extensions.getExtension('vscode.markdown-math');
  return ext ? vscode.Uri.joinPath(ext.extensionUri, 'notebook-out') : null;
};
const webviewOptions = () => ({ enableScripts: true, localResourceRoots: [mediaDir(), katexDir()].filter(Boolean) });

function webviewHtml(webview) {
  const uri = f => webview.asWebviewUri(vscode.Uri.joinPath(mediaDir(), f)).toString();
  const kd = katexDir();
  const katex = kd && fs.existsSync(path.join(kd.fsPath, 'katex.min.css'))
    ? `<link rel="stylesheet" href="${webview.asWebviewUri(vscode.Uri.joinPath(kd, 'katex.min.css'))}">` : '';
  return fs.readFileSync(path.join(__dirname, 'media', 'webview.html'), 'utf8')
    .replace(/\{\{cspSource\}\}/g, webview.cspSource)
    .replace('{{katex}}', katex)
    .replace('{{css}}', uri('webview.css'))
    .replace('{{js}}', uri('webview.js'));
}

// CommonMark only lets an ordered list interrupt a paragraph if it starts at 1, so a list "4. ..." right after
// a "**Method**" line renders as one paragraph. The agent writes such lists (numbering continues across headings). This markdown-it plugin (contributed in
// package.json, applied by VS Code to markdown.api.render and to the built-in preview) lets any "N. text" line end a paragraph.
function extendMarkdownIt(md) {
  md.block.ruler.before('list', 'orderedListInterrupt', (state, startLine, endLine, silent) => {
    if (!silent || state.parentType !== 'paragraph' || state.sCount[startLine] - state.blkIndent > 3) return false;
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    return /^\d{1,9}[.)] +\S/.test(state.src.slice(pos, state.eMarks[startLine]));
  }, { alt: ['paragraph'] });
  return md;
}

module.exports = { activate, deactivate };
