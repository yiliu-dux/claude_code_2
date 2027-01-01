// Claude Lite - a thin VS Code wrapper around `claude -p --input-format stream-json`.
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { cfg, runCli, cliCmd, normalizeModel, supportsEffort } = require('./common');
const { ClaudeBackend } = require('./claude');
const { CodexBackend } = require('./codex');

let statusItem;

// ---------- storage: one <id>.json (source of truth) + <id>.md (readable/greppable) per chat ----------

function chatsDir() {
  const d = cfg().get('chatsDir') || path.join(os.homedir(), '.claude-lite', 'chats');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const chatFile = (id, ext) => path.join(chatsDir(), `${id}.${ext}`);

function newChat(provider = cfg().get('provider')) {
  if (!(provider in PROVIDERS)) provider = 'claude';
  const d = new Date(), p2 = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  return {
    id: `${ts}_${crypto.randomBytes(2).toString('hex')}`,
    title: 'New chat',
    cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir(),
    provider, // 'claude' | 'codex': fixed once the chat has messages
    sessionId: null, // the CLI's session (Claude) / thread (Codex) id
    created: Date.now(),
    updated: Date.now(),
    settings: checkDefaults(provider).settings,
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
    .map(f => {
      const id = f.slice(0, -5);
      try {
        const chat = loadChat(id, dir);
        return chat?.id === id ? chat : null;
      } catch { return null; }
    })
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
    m.role === 'assistant' ? `## ${providerOf(chat).label}${m.rewound ? ' (rewound)' : ''}\n\n${m.md}` :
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

// ---------- clickable file and directory paths in rendered output ----------

// A path (Windows, UNC, POSIX, ~/, ./ or relative) followed by an optional :line[:col] or #L<line>[C<col>].
const PATH = String.raw`(?:[A-Za-z]:[\\/]|\\\\|~?/|\.{1,2}[\\/])?(?:[\w.@+-]+[\\/])*[\w.@+-]*[\w@+-]`;
const LOC = String.raw`(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?)?`;
const PATH_RE = new RegExp(String.raw`(?<![\w/\\.~:-])(${PATH}[\\/]?)${LOC}`, 'g');
const HREF_RE = new RegExp(String.raw`^(${PATH}[\\/]?)${LOC}$`);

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

// Maps a path as the agent wrote it to an existing file or directory on this host, else null.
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
  try {
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    return stat?.isFile() || stat?.isDirectory() ? abs : null;
  }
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

// ---------- providers: Claude and Codex behind one interface (claude.js, codex.js) ----------

const PROVIDERS = { claude: ClaudeBackend, codex: CodexBackend };
const providerOf = chat => PROVIDERS[chat.provider] || ClaudeBackend; // chats saved before Codex support have no provider
const NAMES = { model: 'Model', effort: 'Effort', thinking: 'Thinking', permissionMode: 'Permissions' }; // for notes
const optionsOf = B => Object.fromEntries(Object.entries(B.CHOICES).map(([k, vs]) => [k, vs.map(v => [v, B.LABELS[v] ?? v])]));

const AW_MARKER = '[[compact+continue]]'; // autowork: the agent's "compact me and continue" signal
const awNudges = provider => (cfg().get(provider === 'codex' ? 'codexAutoworkNudgeTokens' : 'autoworkNudgeTokens') || []).map(Number).filter(n => n > 0).sort((a, b) => a - b); // context tokens at which the agent is reminded
const num = n => Math.round(n).toLocaleString('en-US');

// ---------- model lists: asked from each CLI itself (same data as its own model picker) ----------

const modelFetches = {}; // provider -> pending fetch

function postModels(target) {
  const hiddenModels = cfg().get('hiddenModels', []);
  for (const s of target ? [target] : ChatSession.sessions.values()) s.post({ type: 'models', provider: s.chat.provider, hiddenModels, ...s.B.models });
}

// Fix up chats whose model was set before the current list was known (e.g. "Opus 5.5" -> "opus").
function normalizeChats(provider) {
  for (const s of ChatSession.sessions.values()) {
    if (s.chat.provider !== provider) continue;
    const m = normalizeModel(s.B.models, s.chat.settings.model), renamed = m.ok && m.value !== s.chat.settings.model;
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
  warnDefaults(provider);
}

// Fetched on activation (the default provider), when a chat of the other provider opens, and on "Refresh Models".
// No fallback list on purpose: if the fetch fails the UI says so. Resolves to the list, or null on failure.
function fetchModels(provider = 'claude') {
  const B = PROVIDERS[provider];
  if (modelFetches[provider]) return modelFetches[provider];
  B.models = { ...B.models, state: 'loading', error: '' };
  postModels();
  return modelFetches[provider] = (async () => {
    try {
      // Logged out, the CLI's list lacks the models, which would show up as a misleading "default model isn't in the list".
      if (await B.loggedIn() === false) { offerLogin(provider); throw new Error(`Not logged in (run ${provider} ${B.loginArgs.join(' ')})`); }
      B.models = { ...(await B.fetchModels(() => postModels())), state: 'ok', error: '' };
    } catch (e) {
      B.models = { state: 'error', list: [], error: e.message, commands: [] };
    }
    delete modelFetches[provider];
    // Normalize first, so the webview rebuilds the dropdown around the final value instead of keeping a stale "(custom)".
    if (B.models.state === 'ok') normalizeChats(provider);
    postModels();
    return B.models.state === 'ok' ? B.models.list : null;
  })();
}
const ensureModels = provider => { if (PROVIDERS[provider].models.state === 'loading' && !modelFetches[provider]) fetchModels(provider); };

// ---------- validating user defaults against what the CLI / this UI actually support ----------

// Returns sanitized defaults plus a list of problems (invalid values fall back to the CLI default).
// Model and effort are set per provider (default* / codexDefault*); the permission mode is shared.
function checkDefaults(provider = 'claude') {
  const B = PROVIDERS[provider], c = cfg(), problems = [], warn = p => problems.push(p);
  const s = provider === 'claude'
    ? { model: c.get('defaultModel'), effort: c.get('defaultEffort'), thinking: c.get('defaultThinking'), permissionMode: c.get('defaultPermissionMode') }
    : { model: c.get('codexDefaultModel'), effort: c.get('codexDefaultEffort'), thinking: 'default', permissionMode: c.get('defaultPermissionMode') };
  const m = normalizeModel(B.models, s.model);
  if (m.ok === false) { warn(`Default model "${s.model}" isn't in the model list`); s.model = ''; }
  else s.model = m.value;
  for (const [k, list] of Object.entries(B.CHOICES)) {
    if (!list.includes(s[k] ?? '')) { warn(`Default ${k} "${s[k]}" isn't one of: ${list.filter(Boolean).join(', ')}`); s[k] = list[0]; }
  }
  if (s.effort && m.info && !supportsEffort(m.info, s.effort)) {
    warn(`${m.info.displayName} doesn't support effort "${s.effort}"`);
    s.effort = '';
  }
  return { settings: s, problems };
}

async function warnDefaults(provider = 'claude') {
  const { problems } = checkDefaults(provider);
  if (!problems.length) return;
  const pick = await vscode.window.showWarningMessage(`Claude Lite (${PROVIDERS[provider].label}): ${problems.join('; ')}. Using the CLI default instead.`, 'Open Settings');
  if (pick) vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.claude-lite');
}

// ---------- CLI update check (check only; `<cli> update` itself installs, so it only runs when the user clicks) ----------

const NPM_PACKAGES = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };

async function installedVersion(bin) {
  const { err, out } = await runCli(bin, ['--version']);
  const v = /\d+\.\d+\.\d+/.exec(out);
  if (v) return v[0];
  throw err || new Error(`unexpected output: ${out}`);
}

// Claude's update channel ("latest" or "stable") is only readable from the Windows-side settings file.
function updateChannel(bin) {
  if (bin !== 'claude' || cfg().get('useWsl')) return 'latest';
  try {
    const ch = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8')).autoUpdatesChannel;
    return ch === 'stable' ? 'stable' : 'latest';
  } catch { return 'latest'; }
}

function publishedVersion(bin, channel) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://registry.npmjs.org/-/package/${NPM_PACKAGES[bin]}/dist-tags`, { timeout: 15_000 }, res => {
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

function runUpdate(bin) {
  let c = cliCmd(bin, ['update']);
  // Codex only knows it was installed by npm (and so how to update) when started through the npm shim.
  if (bin === 'codex' && process.platform === 'win32' && !cfg().get('useWsl')) c = { cmd: 'cmd.exe', args: ['/k', cfg().get('codexPath') || bin, 'update'] };
  vscode.window.createTerminal({ name: `${bin} update`, shellPath: c.cmd, shellArgs: c.args }).show();
}

async function checkForUpdate(bin) {
  if (!cfg().get('checkForUpdates')) return;
  const channel = updateChannel(bin);
  let have, want;
  try {
    [have, want] = await Promise.all([installedVersion(bin), publishedVersion(bin, channel)]);
  } catch (e) {
    console.warn(`Claude Lite: ${bin} update check failed - ${e.message}`); // also the case when that CLI is not installed
    return;
  }
  if (!olderThan(have, want)) return;
  const pick = await vscode.window.showWarningMessage(
    `Claude Lite: ${PROVIDERS[bin].label} CLI ${have} is out of date (${channel}: ${want}).`, `Run ${bin} update`, 'Disable Check');
  if (pick === 'Disable Check') cfg().update('checkForUpdates', false, vscode.ConfigurationTarget.Global);
  else if (pick) runUpdate(bin);
}

// ---------- login (checked before the model list; the login itself runs in a terminal) ----------

let loginTerm, loginProvider, loginPrompt = false;

function runLogin(provider = 'claude') {
  if (loginTerm && loginTerm.exitStatus === undefined) return loginTerm.show();
  const c = cliCmd(provider, PROVIDERS[provider].loginArgs);
  loginProvider = provider;
  loginTerm = vscode.window.createTerminal({ name: `${provider} login`, shellPath: c.cmd, shellArgs: c.args });
  loginTerm.show();
}

async function offerLogin(provider) {
  if (loginPrompt) return;
  loginPrompt = true;
  try {
    const pick = await vscode.window.showWarningMessage(`Claude Lite: not logged in to ${PROVIDERS[provider].label}.`, 'Log in');
    if (pick) runLogin(provider);
  } finally { loginPrompt = false; }
}

// ---------- plan usage (account-wide per provider, so it lives in the status bar) ----------

// provider -> [{ k: '5h', pct: 0-100 | null, resetsAt: epoch seconds }] as reported by its backend
let usageItem, globalState, lastUsage = {};
const planHot = provider => (lastUsage[provider] || []).some(w => w.pct >= 95 && !(w.resetsAt && w.resetsAt * 1000 <= Date.now()));

function relIn(resetsAt) {
  const m = Math.max(0, Math.round((resetsAt * 1000 - Date.now()) / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`;
}

function usageText(provider) {
  const ws = lastUsage[provider];
  if (!ws?.length) return null;
  const at = w => (w.resetsAt ? new Date(w.resetsAt * 1000).toLocaleString() : '?');
  return {
    text: ws.map(w => w.pct == null ? `(? / ${w.k})`
      : w.resetsAt && w.resetsAt * 1000 <= Date.now() ? `0% (reset / ${w.k})`
      : `${Math.round(w.pct)}% (${w.resetsAt ? relIn(w.resetsAt) : '?'} / ${w.k})`).join(' | '),
    title: `${PROVIDERS[provider].label} plan usage (updated after each turn)\n${ws.map(w => `${w.k} window resets ${at(w)}`).join('\n')}`,
  };
}

// Status bar: the usage of the active chat's provider.
function showStatusUsage() {
  const u = usageText(ChatSession.active?.chat.provider || cfg().get('provider')) || usageText('claude');
  if (!u || !usageItem) return usageItem?.hide();
  usageItem.text = u.text;
  usageItem.tooltip = u.title;
  usageItem.show();
}

// Re-renders usage in the chats of a provider (all if none given) and in the status bar. Called on new data and every minute.
function showUsage(provider, windows) {
  if (windows) { lastUsage[provider] = windows; globalState?.update('usage2', lastUsage); }
  for (const s of ChatSession.sessions.values()) if (!provider || s.chat.provider === provider) s.showRate();
  showStatusUsage();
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
    this.be = null; // the backend (claude.js / codex.js) while its process runs
    chat.provider ??= 'claude';
    chat.applied ??= { ...chat.settings }; // what the process has: its start values, then each change the backend confirmed
    if (!this.B.CHOICES.permissionMode.includes(chat.settings.permissionMode)) chat.settings.permissionMode = chat.applied.permissionMode = this.B.CHOICES.permissionMode[0]; // e.g. the removed 'manual'
    if (chat.cache) { chat.caches = { [chat.cache.model ?? chat.settings.model ?? '']: { ttl: chat.cache.ttl, until: chat.cache.until } }; delete chat.cache; } // chats saved with a single cache
    this.appliedCacheRev = null; // cacheTtl / autoCompactPercent in force when the process started (Claude)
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
    this.asks = new Map(); // request id -> { title, detail, canAlways } of a permission card waiting for the user's answer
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

  get B() { return providerOf(this.chat); }

  modelName(model = this.be?.activeModel ?? this.chat.applied.model) {
    const info = normalizeModel(this.B.models, model).info;
    if (info?.value === 'default') return info.displayName?.match(/^Default \((.+)\)$/)?.[1] || info.resolvedModel || 'Default model';
    return info?.displayName || model || 'Default model';
  }
  hasConversation() { return !!(this.chat.sessionId || this.chat.forkFrom); }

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
        const messages = await Promise.all(this.chat.messages.map(async (msg, idx) => ({ idx, role: msg.role, rewound: msg.rewound, html: await this.html(msg.md, msg.role), ts: this.stamp(idx), ctx: msg.ctx, model: msg.model })));
        this.post({ type: 'init', chatId: this.chat.id, provider: this.chat.provider, label: this.B.label, caps: this.B.caps, locked: this.chat.messages.length > 0, settings: this.chat.settings, options: optionsOf(this.B), messages, busy: this.busy, autowork: this.awOn(), asks: [...this.asks.keys()].map(id => this.askCard(id)) });
        this.postAgent();
        this.syncPending();
        this.postContext();
        this.postCache();
        this.showRate();
        postModels(this);
        ensureModels(this.chat.provider);
        break;
      }
      case 'archive': // close first: an open tab would re-save the chat
        this.panel.dispose();
        moveChat(this.chat.id, chatsDir(), archiveDir());
        break;
      case 'pickChat': vscode.commands.executeCommand('claudeLite.openChat'); break;
      case 'refreshModels': fetchModels(this.chat.provider); break;
      case 'provider': this.setProvider(m.value); break;
      case 'restart':
        if (this.busy) { this.note('Stop the current turn before restarting'); break; }
        this.kill(); // the next message starts a fresh process (resuming the session) with the current settings
        this.note('Restarted - the next message starts a fresh process');
        break;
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
        const model = this.chat.settings.model;
        const info = normalizeModel(this.B.models, model).info;
        const v = await vscode.window.showInputBox({ prompt: 'Model display name, alias or full ID', value: model && info?.value === model ? info.displayName || model : model || '', placeHolder: this.chat.provider === 'claude' ? 'e.g. Haiku 5.5' : 'e.g. GPT-6.1 Terra' });
        if (v === undefined) break;
        const m = normalizeModel(this.B.models, v);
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
        try {
          const uri = vscode.Uri.file(m.file);
          if ((await fs.promises.stat(m.file)).isDirectory()) {
            if (vscode.workspace.getWorkspaceFolder(uri)) {
              await vscode.commands.executeCommand('revealInExplorer', uri);
            } else {
              const open = 'Open in New Window';
              const choice = await vscode.window.showInformationMessage(`Folder outside this workspace: ${m.file}`, open);
              if (choice === open) await vscode.commands.executeCommand('vscode.openFolder', uri, true);
            }
          } else {
            const pos = new vscode.Position(Math.max(0, m.line - 1), Math.max(0, m.col - 1));
            await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(pos, pos) });
          }
        } catch (e) { this.note(`Error: could not open ${m.file}: ${e.message}`); }
        break;
      }
    }
  }

  // Switching provider is only possible while the chat is empty: a session / thread belongs to one CLI.
  setProvider(p) {
    const c = this.chat;
    if (!(p in PROVIDERS) || p === c.provider) return;
    if (c.messages.length || this.busy) { this.note('A chat keeps its provider - open a new chat to use the other one'); return this.onMessage({ type: 'ready' }); }
    this.kill();
    c.provider = p;
    c.settings = checkDefaults(p).settings;
    c.applied = { ...c.settings };
    cfg().update('provider', p, vscode.ConfigurationTarget.Global); // new chats start with the last one used
    this.onMessage({ type: 'ready' });
  }

  applySetting(key, value) {
    if (this.chat.settings[key] === value) return;
    this.chat.settings[key] = value;
    this.live(key);
    const effortFix = key === 'model' ? this.checkEffort() : '';
    saveChat(this.chat);
    this.note(effortFix || (this.be && this.busy ? `${NAMES[key]}: applies from the next request` : ''));
    if (key === 'model') this.postCache();
  }

  // Sends a changed setting to the running process; chat.applied follows when the backend confirms (settingReply).
  // Without a process nothing is needed: start() passes the current settings.
  live(key) { this.be?.apply(key, this.chat.settings[key] ?? ''); }

  // No fallback: a refused change is reported and the dropdown goes back to what the process really has.
  settingReply(key, value, error) {
    const s = this.chat.settings, a = this.chat.applied;
    if (!error) a[key] = value;
    else {
      this.note(`Warning: ${NAMES[key]} not applied: ${error}`);
      if ((s[key] ?? '') === value) { s[key] = a[key] ?? ''; this.post({ type: 'setting', key, value: s[key] }); }
    }
    saveChat(this.chat);
    if (key === 'model') this.postCache();
  }

  // Changes that need a new process (model, effort, thinking and permissions are applied live); the Send button shows "Send + Restart" for them.
  syncPending() {
    const changes = [];
    if (this.B.envRev !== undefined && this.appliedCacheRev !== null && this.appliedCacheRev !== this.B.envRev) changes.push('Cache TTL / auto-compact / prompt settings changed');
    this.post({ type: 'pending', restart: !!this.be && changes.length > 0, changes });
    return changes.length > 0;
  }

  // Resets an effort level the chat's model doesn't support; returns a note for the status line, or ''.
  checkEffort() {
    const { model, effort } = this.chat.settings, info = normalizeModel(this.B.models, model).info;
    if (!effort || !info || supportsEffort(info, effort)) return '';
    this.chat.settings.effort = '';
    this.post({ type: 'setting', key: 'effort', value: '' });
    this.live('effort');
    return `${info.displayName} doesn't support effort ${effort} - reset to default`;
  }

  push(msg) {
    msg.ts = Date.now();
    msg.ctx = this.ctxNow(); // context size when the message appeared, shown next to its age
    if (msg.role === 'assistant' || msg.role === 'tool' || msg.role === 'btw') msg.model = this.modelName();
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
    if (this.renderSeq.get(idx) === seq) this.post({ type: 'upsert', idx, role: m.role, rewound: m.rewound, html, ts: this.stamp(idx), ctx: m.ctx, model: m.model });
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
    if (b) { clearTimeout(this.idleTimer); this.idleTimer = null; } // a request is going out: the cache is renewed, re-armed by cache()
    this.post({ type: 'busy', busy: b });
    clearInterval(this.ctxTimer);
    this.ctxTimer = null;
    if (b) { // refresh the context bar while a turn runs
      this.be?.requestContext();
      this.ctxTimer = setInterval(() => this.be?.requestContext(), 5000);
    }
  }

  send(text) {
    text = text.trim();
    // Slash commands the CLI's print mode doesn't support are emulated here.
    const slash = text.match(/^\/(btw|fork|rewind|rename)\b\s*([\s\S]*)$/);
    if (slash?.[1] === 'rename') return slash[2].trim() ? this.rename(slash[2]) : this.note('Usage: /rename <name>');
    if (slash?.[1] === 'btw') return slash[2] ? this.btw(slash[2]) : this.note('Usage: /btw <question>');
    if (slash?.[1] === 'fork') return this.fork();
    if (slash?.[1] === 'rewind') return this.rewind();
    if (!this.B.caps.slashCommands && /^\/compact\b/.test(text)) return this.manualCompact();
    if (!text || this.busy) return;
    this.awRuns = 0;
    this.sendUser(text, this.awOn() && !this.awBriefed ? `${this.awText()}\n\n${text}` : text);
    this.awBriefed = this.awOn();
  }

  // /compact for a backend whose CLI has no slash commands of its own.
  manualCompact() {
    if (this.busy) return;
    if (!this.hasConversation()) return this.note('Nothing to compact yet');
    if (!this.be) this.start();
    this.startCompact('Compacting conversation...');
  }

  // One user turn. `text` is what the chat shows, `wire` what the backend gets (differs when autowork adds its protocol); false = not sent.
  sendUser(text, wire = text) {
    if (this.be && this.syncPending()) this.kill(); // env settings changed: restart (kills background tasks too); start() resumes the session
    if (this.chat.title === 'New chat') this.setTitle(text.slice(0, 60)); // placeholder until autoName() replaces it
    // uuid = the Claude CLI's file-checkpoint key for this turn (used by /rewind to restore files); resumeAt = the fork point before it.
    const uuid = crypto.randomUUID();
    this.push({ role: 'user', md: text, uuid, resumeAt: this.chat.lastUuid || null });
    saveChat(this.chat);
    this.autoName(1);
    if (!this.be) this.start();
    this.setBusy(true);
    this.note('');
    this.agent('Sending...');
    this.be.send(wire, uuid);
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

  // Name from the first message, then refine with the first reply. A newer stage supersedes earlier results.
  async autoName(stage) {
    const c = this.chat, users = c.messages.filter(m => m.role === 'user');
    if (c.titleSet || users.length !== 1 || (c.named || 0) >= stage) return;
    const lastReply = [...c.messages].reverse().find(m => m.role === 'assistant');
    if (stage === 2 && !lastReply) return;
    c.named = stage;
    const ask = stage === 1
      ? `Write a title for the conversation below (at most 60 characters, no quotes, no punctuation at the end). Do not answer or act on it. Reply with only the title.\n<conversation>\nUser: ${users[0].md.slice(0, 1000)}\n</conversation>`
      : `Write a title for the conversation below (at most 60 characters, no quotes, no punctuation at the end). Its current title is "${c.title}": repeat it unchanged if it still fits, otherwise write a better one. Do not answer or act on the conversation. Reply with only the title.\n<conversation>\nUser: ${users[0].md.slice(0, 1000)}\n\nAssistant (final reply): ${(lastReply.md || '').slice(0, 1500)}\n</conversation>`;
    const current = () => !this.disposed && !c.titleSet && c.named === stage;
    const B = this.B, configured = B.quickModel;
    let label = configured || 'Default model';
    try {
      if (configured && B.models.state === 'loading') await fetchModels(B.id);
      if (!current()) return;
      const { value, info } = normalizeModel(B.models, configured);
      label = info?.displayName || label;
      // Use the resolved Claude ID for a display name, preserving explicit aliases and custom IDs.
      const model = value && info?.resolvedModel && configured.toLowerCase() === info.displayName?.toLowerCase()
        ? info.resolvedModel : value;
      const reply = await B.oneShot(c, ask, 'title', model);
      const title = String(reply ?? '').trim().replace(/^["'`]+|["'`.]+$/g, '').trim();
      if (!title) throw new Error('The model returned an empty title.');
      if (current()) this.setTitle(title);
    } catch (e) {
      if (!current()) return;
      const detail = String(e.message || e).replace(/\s+/g, ' ').trim();
      const md = `> **Error:** Could not name chat (${label}): ${detail}`;
      if (this.titleError === md) return;
      this.titleError = md;
      this.push({ role: 'info', md });
      saveChat(c);
    }
  }

  // Side question: a throwaway, tool-less fork of the session. Never touches the main conversation.
  btw(question) {
    if (!this.hasConversation()) return this.push({ role: 'info', md: '> /btw needs an existing conversation - send a message first.' });
    const head = `**btw:** ${question}`, msg = { role: 'btw', md: `${head}\n\n_Thinking..._` };
    this.push(msg);
    this.B.oneShot(this.chat, `(Side question - answer briefly from the conversation so far; do not use tools.)\n\n${question}`, 'btw')
      .catch(e => `/btw failed\n\n${fence('', e.message)}`)
      .then(answer => {
        // Found by identity: a /rewind meanwhile may have removed it or shifted the indexes.
        const idx = this.chat.messages.indexOf(msg);
        if (idx < 0 || this.disposed) return;
        msg.md = `${head}\n\n${answer}`;
        this.upsert(idx);
        saveChat(this.chat);
      });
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
    })), { placeHolder: 'Rewind the conversation (and file edits, where supported) to just before this message' });
    if (!pick || this.busy) return;
    const target = this.chat.messages[pick.idx];
    if (target?.role !== 'user' || target.rewound) return;
    if (target.resumeAt === undefined) return this.note('This message predates /rewind support');
    this.kill();
    const sid = this.chat.sessionId || this.chat.forkFrom;
    let files = this.B.caps.rewindFiles ? 'Files were not restored (message saved before file rewind support).' : `Files were not restored (${this.B.label} has no file checkpoints).`;
    if (this.B.caps.rewindFiles && target.uuid && sid) {
      this.note('Restoring files...');
      this.restoring = true; // Stop is ignored meanwhile: unlocking the UI here would allow sending mid-rewind
      this.setBusy(true);
      files = await this.B.restoreFiles(this.chat, target, sid);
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
    if (at === undefined && !this.hasConversation()) return this.push({ role: 'info', md: '> /fork needs an existing conversation - send a message first.' });
    saveChat(c);
    const sid = c.sessionId || c.forkFrom;
    const f = Object.assign(newChat(c.provider), {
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

  start() {
    this.chat.applied = { ...this.chat.settings };
    this.appliedCacheRev = this.B.envRev;
    this.be = new this.B(this);
    this.syncPending();
    this.be.start();
  }

  // The backend's process ended (code) or never started (startError). Ignored after an intentional kill().
  onExit(be, code, errTail, startError) {
    if (this.be !== be) return;
    this.be = null;
    this.bg = [];
    this.clearAsks();
    this.syncPending();
    this.awCompacting = false;
    const label = this.B.label;
    if (startError) this.fail(null, `Failed to start ${label}: ${startError}`);
    else if (this.busy) this.fail(null, `${label} exited (code ${code})\n\n${fence('', errTail.trim() || '(no stderr)')}`, `${label} exited (code ${code})`);
  }

  // The backend gave up on a turn or its thread: say so, stop the process, unlock the UI. (be = the reporter, ignored if no longer current.)
  fail(be, text, status = text.split('\n')[0]) {
    if (be && this.be !== be) return;
    if (be) this.kill();
    this.push({ role: 'info', md: `> **Error:** ${text}` });
    this.agent(`Error: ${status}`);
    this.setBusy(false);
    saveChat(this.chat);
  }

  kill() {
    const be = this.be;
    this.be = null;
    clearTimeout(this.idleTimer); this.idleTimer = null; this.idleCompacting = false;
    this.awCompacting = false;
    this.bg = [];
    this.running.clear();
    this.clearAsks();
    be?.kill();
    this.syncPending();
  }

  stop() {
    if (!this.busy || this.restoring) return;
    if (!this.be) return this.setBusy(false); // nothing left to interrupt - never leave the UI locked
    this.interrupted = true;
    this.agent('Stopping...');
    this.be.interrupt();
    const be = this.be;
    setTimeout(() => { // hard fallback if the interrupt is ignored
      if (this.busy && this.be === be) {
        this.kill();
        this.interrupted = false;
        this.push({ role: 'info', md: '> Stopped' });
        this.agent('Stopped');
        this.setBusy(false);
        saveChat(this.chat);
      }
    }, 3000);
  }

  // ---------- backend hooks: what claude.js / codex.js report (their events, normalized) ----------

  onInit(id) { this.chat.sessionId = id; this.waitingForModel(); }
  waitingForModel() { this.agent(`Waiting for ${this.modelName()}...`); }
  status(text) { this.agent(text); }

  // A turn the backend started by itself (e.g. a Claude background task finished): show it as running.
  turnBegin(note = '') {
    if (this.busy || this.restoring) return;
    this.setBusy(true);
    this.agent(`${note ? note + ' - ' : ''}${this.modelName()} is continuing${note ? '...' : ' on its own...'}`);
  }

  // Agent text: textStart() opens a message, textDelta() streams into it, textDone() has the final text.
  textStart() { this.streamIdx = this.push({ role: 'assistant', md: '' }); this.agent('Writing response...'); }
  textDelta(t) {
    if (this.streamIdx == null) return;
    this.chat.messages[this.streamIdx].md += t;
    this.scheduleUpsert(this.streamIdx);
  }
  textDone(text) {
    if (this.streamIdx == null) return void this.push({ role: 'assistant', md: text });
    this.chat.messages[this.streamIdx].md = text;
    this.chat.messages[this.streamIdx].model = this.modelName();
    this.chat.messages[this.streamIdx].ctx = this.ctxNow(); // includes this response now
    this.upsert(this.streamIdx);
    this.streamIdx = null;
  }

  // Tool calls: b = { id, name, input } (the Claude tool_use shape; Codex items are mapped onto it).
  toolStart(b) {
    const started = Date.now();
    const file = b.input?.file_path || b.input?.notebook_path; // remembered for link resolution, see touchedFiles()
    const i = b.input || {}, edit = i.old_string != null && i.new_string != null ? { old: String(i.old_string), new: String(i.new_string) } : null; // full text for "Open diff"
    this.tools.set(b.id, { idx: this.push({ role: 'tool', md: toolMd(b, null, false, started), ...(file && { file }), ...(edit && { edit }) }), block: b, started });
    this.running.set(b.id, toolLabel(b));
    this.showRunning();
  }

  toolDone(id, text, isErr) {
    const t = this.tools.get(id);
    if (!t) return;
    if (this.running.delete(id) && this.busy) this.showRunning();
    this.chat.messages[t.idx].md = toolMd(t.block, text, isErr, t.started, Date.now());
    this.upsert(t.idx);
  }

  // Subagent events only update the status line, e.g. 'Agent "Find tests": running Grep: describe'.
  subagent(parentId, tool, task) {
    const who = task || this.tools.get(parentId)?.block.input?.description || 'subagent';
    this.agent(`Agent "${who}": ${tool ? 'running ' + toolLabel(tool) : 'thinking...'}`);
  }

  tasks(list) {
    this.bg = list;
    if (!this.busy && this.bg.length) this.agent(`Idle | ${this.bgText()}`);
  }
  idleStatus(text) { if (!this.busy) this.agent(text); }

  compacted({ trigger, pre }) {
    const how = this.awCompacting ? ' by autowork' : this.idleCompacting ? ' while idle, before the prompt cache expired' : trigger === 'auto' ? ' automatically' : trigger === 'manual' ? ' (manual)' : '';
    this.push({ role: 'info', md: `> Context compacted${how}${pre > 0 ? ` (was ${Math.round(pre / 1000)}k tokens)` : ''}` });
    this.awNudged = 0; // usage dropped: the nudges start over
    for (const c of Object.values(this.chat.caches || {})) c.until = 0; // the old prefix is gone (for every model): cold until the next response
    this.postCache();
  }

  // Prompt cache (Claude): the response renewed the cache of `model`, counted from when the request was sent.
  cache(model, ttl, sent) {
    (this.chat.caches ??= {})[model] = { ttl, until: sent + ttl };
    this.postCache();
    this.armIdleCompact(model, sent, ttl);
  }

  // Context size: { used } while streaming (an estimate, only shown once a window is known), { used, window, model } = exact.
  usage(u) {
    const c = this.chat.context;
    if (!c && !u.window) return;
    this.chat.context = { ...c, ...u };
    this.postContext();
    if (u.window) saveChat(this.chat);
  }

  // Plan usage windows [{ k, pct, resetsAt }]; account-wide, so it is kept outside the chat.
  rate(windows) { showUsage(this.chat.provider, windows); }
  showRate() { const u = usageText(this.chat.provider); if (u) this.post({ type: 'rate', ...u }); }

  // ---------- idle compaction (Claude) ----------

  // Same rule as the CLI's own (which only arms for attended entrypoints): shortly before a 1h cache goes cold,
  // compact a big context while the cache still makes the summary request cheap. Fires at 0.9 x TTL after the last request was sent.
  armIdleCompact(model, sent, ttl) {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (ttl !== 3600e3 || !this.be || !cfg().get('idleCompact')) return;
    const at = sent + 0.9 * ttl;
    const until = sent + ttl;
    this.idleTimer = setTimeout(() => this.idleCompact(model, at, until), Math.max(0, at - Date.now()));
  }

  idleCompact(model, at, until) {
    this.idleTimer = null;
    const late = Date.now() - at, used = this.chat.context?.used || 0, min = Math.max(100000, Number(cfg().get('idleCompactMinTokens')) || 200000);
    // Safety checks; the first failing one wins. "late": the timer fired after a sleep/suspend, so the cache may be cold already
    // (compacting a cold context costs a full-price request) - the CLI uses the same 60 s limit.
    const skip = !this.be || this.disposed || !cfg().get('idleCompact') ? 'off'
      : late > 60_000 ? `timer fired ${Math.round(late / 60000)} min late (computer asleep?), cache probably cold`
      : this.busy || this.asks.size || this.restoring ? 'busy'
      : model !== (this.chat.applied.model ?? '') ? 'model changed, the cache belongs to the old model (compacting on the new one is a full-price request)'
      : this.chat.caches?.[model]?.until !== until ? 'busy' // a newer request renewed the cache
      : used < min ? 'small'
      : planHot(this.chat.provider) ? 'near the plan limit'
      : null;
    if (skip) {
      if (skip.length > 10) this.note(`Idle compaction skipped: ${skip}`);
      return;
    }
    this.idleCompacting = true;
    this.startCompact('Compacting while idle, before the prompt cache expires...');
  }

  // ---------- autowork (global toggle): the agent compacts itself at clean points and continues ----------
  // Protocol: when the context is getting large and work is left, the agent ends its message with AW_MARKER; the extension then
  // compacts and sends a continue message. Nudges (claudeLite.autoworkNudgeTokens) ask for that as the context grows; the hard limit
  // is the CLI's own auto-compact (autoCompactTokens). A turn without the marker is simply finished. The agent reads its context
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
    const c = this.chat.context, hard = this.B.hardLimit();
    const text = `Context usage: ${c ? `${num(c.used)} tokens (window ${num(c.window)})` : 'not known yet'}. `
      + `Reminders at ${awNudges(this.chat.provider).map(num).join(', ') || 'none'}${hard ? `; the CLI force-compacts at ${num(hard)}` : ''}.\n`;
    if (text === this.awLast) return;
    this.awLast = text;
    try { fs.writeFileSync(this.awFile, text); } catch { /* the agent then reads an old or missing file; not fatal */ }
  }

  // With every usage update while the agent works: once usage passes the next nudge percentage, send a reminder. It is a user
  // turn, which the CLI delivers between tool calls (no interrupt).
  awCheck() {
    if (!this.awOn() || !this.busy || !this.be || this.awCompacting || this.interrupted || !this.chat.context) return;
    const { used } = this.chat.context, nudges = awNudges(this.chat.provider), due = nudges.filter(n => used >= n).length;
    if (due <= this.awNudged) return;
    this.awNudged = due;
    const hard = this.B.hardLimit();
    const text = `AUTOWORK: context is at ${num(used)} tokens${hard ? ` (the CLI force-compacts at ${num(hard)})` : ''}. If work is left, finish the current step, write a short handoff and end your message with ${AW_MARKER} on its own last line. If you are done, just finish normally.`;
    this.push({ role: 'info', md: `> Autowork reminder ${due}/${nudges.length} sent to the agent:\n>\n> ${text}` });
    this.be.nudge(text);
  }

  // After every result: finish our compaction -> continue, or look for the marker -> compact.
  autoworkNext(interrupted, failed) {
    const compacting = this.awCompacting, max = Number(cfg().get('autoworkMaxRounds')) || 10;
    this.awCompacting = false;
    if (!this.awOn() || interrupted || failed || !this.be || this.disposed || this.restoring) return;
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
    if (planHot(this.chat.provider)) return this.push({ role: 'info', md: '> Autowork: near the plan limit, not continuing' });
    this.awRuns++;
    this.awCompacting = true;
    this.startCompact('Autowork: compacting...', `Keep what is done, what is next, key files and decisions, and the user's last message: ${ask}`);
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
    this.be.send(content);
  }

  startCompact(status, prompt = '') {
    this.setBusy(true);
    this.agent(status);
    this.be.compact(prompt);
  }

  // Durations (the webview clock can differ), null = unknown: the selected model's cache, and the longest-lived cache of any other
  // model (the webview warns that switching to a model without a warm cache gives up that one).
  postCache() {
    const now = Date.now(), sel = this.chat.settings.model || '', all = Object.entries(this.chat.caches || {});
    const c = this.chat.caches?.[sel], other = Math.max(0, ...all.filter(([m]) => m !== sel).map(([, o]) => o.until - now));
    this.post({ type: 'cache', msLeft: c ? c.until - now : null, ttl: c?.ttl || null, otherLeft: other || null });
  }

  // Once all tools return, the model is on the next request.
  showRunning() {
    const l = [...this.running.values()];
    if (!l.length) return this.waitingForModel();
    this.agent(l.length === 1 ? `Running ${l[0]}` : `Running ${l.length} tools: ${l.join(', ')}`);
  }

  bgText() {
    const n = this.bg.length;
    // The fixed sentence comes first so it stays visible on the one-line status; the (possibly very long) task commands follow, shortened in the middle. Click the line to see everything.
    const mid = (s, max = 80) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length <= max ? s : s.slice(0, Math.ceil(max / 2) - 2) + ' ... ' + s.slice(-Math.floor(max / 2) + 2); };
    return `${n} background task${n > 1 ? 's' : ''} running, ${this.modelName()} continues when ${n > 1 ? 'they finish' : 'it finishes'}: ${this.bg.map(t => mid(t.description || t.task_type)).join(' | ')}`;
  }

  // A turn ended: { interrupted, failed, label, error, turns, ms } (turns: Claude only).
  result(r) {
    try {
      this.idleCompacting = false;
      const interrupted = this.interrupted || !!r.interrupted, failed = !interrupted && !!r.failed;
      if (interrupted) {
        this.interrupted = false;
        this.push({ role: 'info', md: '> Interrupted' });
      } else if (failed) {
        this.push({ role: 'info', md: `> **Error:** ${r.error}` });
      }
      this.clearAsks();
      this.agent(interrupted ? 'Interrupted' : [failed ? `Error (${r.label})` : 'Done',
        r.turns != null && `${r.turns} turns`, this.bg.length && this.bgText()].filter(Boolean).join(' | '),
        interrupted ? '' : `${(r.ms / 1000).toFixed(1)}s`);
      this.running.clear();
      if (this.streamIdx != null) this.upsert(this.streamIdx); // a stream cut off before the final message: render it once more, with links
      this.streamIdx = null;
      this.setBusy(false);
      saveChat(this.chat);
      if (!interrupted && !failed) this.autoName(2);
      this.autoworkNext(interrupted, failed);
    } finally { if (this.busy) this.setBusy(false); } // the turn is over no matter what
  }

  // ---------- permission prompts: the backend asks, the webview shows a card, answer() replies ----------

  ask({ id, name, input, canAlways }) {
    const title = toolLabel({ name, input });
    this.asks.set(id, { title, detail: askDetail(name, input), canAlways });
    this.agent(`Waiting for permission: ${title}`);
    this.post({ type: 'ask', id, ...this.asks.get(id) });
  }

  askCard(id) { return { id, ...this.asks.get(id) }; }

  answer(id, decision) {
    if (!this.asks.has(id)) return;
    this.dropAsk(id);
    this.be?.answer(id, decision);
  }

  askGone(id) { this.dropAsk(id); }

  dropAsk(id) {
    if (!this.asks.delete(id)) return;
    this.post({ type: 'askGone', id });
    if (this.busy) this.showRunning();
  }

  clearAsks() {
    for (const id of [...this.asks.keys()]) this.dropAsk(id);
  }

  postContext() {
    const c = this.chat.context;
    if (c) this.post({ type: 'ctx', ...c, model: this.modelName(c.model), limit: this.B.compactAt(c.window) });
    this.writeAwUsage();
    this.awCheck();
    this.updateStatusBar();
  }

  updateStatusBar() {
    if (ChatSession.active !== this) return;
    showStatusUsage();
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

// Chat picker with per-row actions and title-bar buttons for archive view and bulk deletion.
function pickChat() {
  const icon = (id, tooltip) => ({ iconPath: new vscode.ThemeIcon(id), tooltip });
  const B = { archive: icon('archive', 'Archive'), unarchive: icon('reply', 'Unarchive'), del: icon('trash', 'Delete permanently') };
  const deleteOlder = icon('history', 'Delete chats older than...');
  const qp = vscode.window.createQuickPick();
  qp.matchOnDescription = qp.matchOnDetail = true;
  let archived = false, confirming = false;
  const refresh = () => {
    const dir = archived ? archiveDir() : chatsDir();
    qp.title = archived ? 'Archived chats' : 'Chats';
    qp.placeholder = archived ? 'Select to unarchive and open' : 'Open a saved chat';
    qp.buttons = [archived ? icon('list-flat', 'Show active chats') : icon('archive', 'Show archived chats'), deleteOlder];
    qp.items = listChats(dir).map(c => ({
      label: c.title,
      description: `${new Date(c.updated).toLocaleString()} | ${path.basename(c.cwd)}`,
      detail: `${c.messages.length} messages | ${normalizeModel(providerOf(c).models, c.settings.model).info?.displayName || c.settings.model || 'default model'}`,
      id: c.id,
      buttons: archived ? [B.unarchive, B.del] : [B.archive, B.del],
    }));
  };
  // An open tab would re-save the chat, so close it before moving/deleting.
  const closeTab = id => ChatSession.sessions.get(id)?.panel.dispose();
  const deleteChat = (id, dir) => {
    closeTab(id);
    for (const ext of ['md', 'json']) fs.rmSync(path.join(dir, `${id}.${ext}`), { force: true });
  };
  const withPrompt = async action => {
    confirming = true; // Keep the picker alive when a prompt takes focus.
    try {
      await action();
    } catch (error) {
      vscode.window.showErrorMessage(`Could not delete chats: ${error.message}`);
    } finally {
      confirming = false;
      refresh();
      qp.show();
    }
  };
  qp.onDidTriggerButton(async button => {
    if (confirming) return;
    if (button !== deleteOlder) {
      archived = !archived;
      refresh();
      return;
    }
    const dir = archived ? archiveDir() : chatsDir();
    const scope = archived ? 'archived' : 'active';
    await withPrompt(async () => {
      const validDays = value => /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
      const value = await vscode.window.showInputBox({
        title: `Delete ${scope} chats older than...`,
        prompt: 'Enter the number of days since the chat was last updated',
        validateInput: input => validDays(input) ? undefined : 'Enter a positive whole number of days.',
      });
      if (value === undefined || !validDays(value)) return;
      const days = Number(value);
      const age = `${days} ${days === 1 ? 'day' : 'days'}`;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      const older = chat => Number.isFinite(chat.updated) && chat.updated < cutoff;
      const ids = new Set(listChats(dir).filter(older).map(chat => chat.id));
      if (!ids.size) {
        vscode.window.showInformationMessage(`No ${scope} chats were last updated more than ${age} ago.`);
        return;
      }
      const label = ids.size === 1 ? 'chat' : 'chats';
      const ok = await vscode.window.showWarningMessage(
        `Permanently delete ${ids.size} ${scope} ${label} last updated more than ${age} ago?`, { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
      for (const chat of listChats(dir)) {
        if (ids.has(chat.id) && older(chat)) deleteChat(chat.id, dir);
      }
    });
  });
  qp.onDidTriggerItemButton(async ({ item, button }) => {
    if (confirming) return;
    const dir = archived ? archiveDir() : chatsDir();
    if (button === B.del) {
      await withPrompt(async () => {
        const ok = await vscode.window.showWarningMessage(`Delete "${item.label}"? This cannot be undone.`, { modal: true }, 'Delete');
        if (ok === 'Delete') deleteChat(item.id, dir);
      });
    } else {
      closeTab(item.id);
      archived ? moveChat(item.id, archiveDir(), chatsDir()) : moveChat(item.id, chatsDir(), archiveDir());
      refresh();
    }
  });
  qp.onDidAccept(() => {
    if (confirming) return;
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

function activate(context) {
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'claudeLite.openChat';
  usageItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  usageItem.command = 'claudeLite.openChat';
  globalState = context.globalState;
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('claudelite-diff', diffProvider));
  lastUsage = globalState.get('usage2') || {};
  showUsage();
  fetchModels(cfg().get('provider') in PROVIDERS ? cfg().get('provider') : 'claude'); // fetched fresh on every VS Code start (no tokens used); validates defaults when done
  Object.keys(PROVIDERS).forEach(checkForUpdate); // compares `<cli> --version` with the npm registry; never installs on its own
  context.subscriptions.push(vscode.window.onDidCloseTerminal(t => {
    if (t === loginTerm) { loginTerm = undefined; fetchModels(loginProvider); } // login finished (or abandoned): re-check and reload models
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    const changed = keys => keys.some(k => e.affectsConfiguration(`claudeLite.${k}`));
    if (changed(['hiddenModels'])) postModels();
    if (changed(['defaultModel', 'defaultEffort', 'defaultThinking', 'defaultPermissionMode'])) warnDefaults('claude');
    if (changed(['codexDefaultModel', 'codexDefaultEffort'])) warnDefaults('codex');
    if (changed(['autowork', 'autoworkNudgeTokens', 'codexAutoworkNudgeTokens', 'autoCompactTokens', 'codexAutoCompactTokens'])) for (const s of ChatSession.sessions.values()) { s.syncAutowork(); s.postContext(); }
    const claude = changed(['cacheTtl', 'autoCompactTokens']), codex = changed(['codexAutoCompactTokens', 'extraPrompt']);
    if (claude) ClaudeBackend.envRev++;
    if (codex) CodexBackend.envRev++;
    if (claude || codex) for (const s of ChatSession.sessions.values()) s.syncPending();
  }));
  const ticker = setInterval(() => showUsage(), 60_000); // keep "resets in" current
  context.subscriptions.push(
    statusItem, usageItem, { dispose: () => clearInterval(ticker) },
    vscode.commands.registerCommand('claudeLite.newChat', () => ChatSession.open(newChat())),
    vscode.commands.registerCommand('claudeLite.openChat', pickChat),
    vscode.commands.registerCommand('claudeLite.login', () => runLogin(ChatSession.active?.chat.provider)),
    vscode.commands.registerCommand('claudeLite.refreshModels', async () => {
      const p = ChatSession.active?.chat.provider || 'claude', list = await fetchModels(p);
      if (list) vscode.window.showInformationMessage(`Claude Lite: ${list.length} ${PROVIDERS[p].label} models loaded`);
      else vscode.window.showErrorMessage(`Claude Lite: could not fetch the model list - ${PROVIDERS[p].models.error}`);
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
  // Claim LaTeX delimiters before Markdown unescapes them. Check the built-in
  // math renderer at parse time because plugins can load in either order.
  md.inline.ruler.before('escape', 'latexDelimiters', (state, silent) => {
    const { src, pos, posMax } = state;
    if (src[pos] !== '\\') return false;
    const display = src[pos + 1] === '[';
    if (!display && src[pos + 1] !== '(') return false;
    const type = display ? 'math_inline_block' : 'math_inline';
    if (!md.renderer.rules[type]) return false;
    const close = display ? ']' : ')';
    for (let i = pos + 2; i + 1 < posMax; i++) {
      if (src[i] !== '\\') continue;
      if (src[++i] !== close) continue;
      const content = src.slice(pos + 2, i - 1).trim();
      if (!content) return false;
      if (!silent) state.push(type, 'math', 0).content = content;
      state.pos = i + 1;
      return true;
    }
    return false;
  });

  // Standalone displays can contain Markdown block markers such as "+ term".
  // Must run before 'lheading', which would take a line with only "=" or "-" as a heading underline.
  md.block.ruler.before('lheading', 'latexDisplay',(state, start, end, silent) => {
    if (!md.renderer.rules.math_block || state.sCount[start] - state.blkIndent >= 4) return false;
    const line = n => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]).trimEnd();
    if (line(start) !== '\\[') return false;
    for (let n = start + 1; n < end; n++) {
      if (state.sCount[n] < state.blkIndent && !state.isEmpty(n)) break;
      if (line(n) !== '\\]') continue;
      const content = state.getLines(start + 1, n, state.blkIndent, false).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push('math_block', 'math', 0);
        token.content = content;
        token.map = [start, n + 1];
        state.line = n + 1;
      }
      return true;
    }
    return false;
  }, { alt: ['paragraph'] });

  md.block.ruler.before('list', 'orderedListInterrupt', (state, startLine, endLine, silent) => {
    if (!silent || state.parentType !== 'paragraph' || state.sCount[startLine] - state.blkIndent > 3) return false;
    const pos = state.bMarks[startLine] + state.tShift[startLine];
    return /^\d{1,9}[.)] +\S/.test(state.src.slice(pos, state.eMarks[startLine]));
  }, { alt: ['paragraph'] });
  return md;
}

module.exports = { activate, deactivate };
