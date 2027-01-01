const vscode = acquireVsCodeApi();
const $ = id => document.getElementById(id);
const log = $('log'), input = $('input');
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
const scroller = $('scroller');
const jumpBottom = $('jumpBottom');
let stick = true;
const atBottom = () => scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 30;
// Scroll events arrive a frame after toBottom(); if more output landed meanwhile, atBottom() would be false
// and wrongly un-stick, so events that merely report our own scroll position are ignored.
let pinnedTop = -1;
function toBottom() {
  scroller.scrollTop = scroller.scrollHeight;
  pinnedTop = scroller.scrollTop;
  stick = true;
  jumpBottom.hidden = true;
}
function syncScroll() {
  // After scrolling away, returning to the old pinned position is a real scroll.
  if (stick && scroller.scrollTop === pinnedTop) return;
  stick = atBottom();
  jumpBottom.hidden = stick;
}
scroller.addEventListener('scroll', syncScroll);
jumpBottom.onclick = () => {
  // Rebuild the scroll box on explicit jumps. Chromium can otherwise keep an
  // outdated wheel-scroll limit even after scrollTop reaches the real bottom.
  scroller.hidden = true;
  void scroller.offsetHeight; // Force layout while hidden.
  scroller.hidden = false;
  toBottom();
  input.focus({ preventScroll: true });
};
// Keep the start of a manually expanded tool result in view when the log grows.
log.addEventListener('click', e => {
  if (e.target.closest('details:not([open]) > summary') && !e.target.closest('a, button')) stick = false;
});
// The top and bottom bars float over the full-page scroller: its padding follows their measured heights (+ 8px margin),
// e.g. when the message box grows. Stay pinned if we were at the bottom.
const barsFit = () => {
  document.body.style.setProperty('--top-h', ($('top').offsetHeight + 16) + 'px');
  document.body.style.setProperty('--bot-h', ($('bottom').offsetHeight + 16) + 'px');
  followOutput();
};
// Let pending scroll events run before following streamed output. Observing the log
// also catches late layout changes (e.g. images) and batches multiple updates per frame.
function followOutput() {
  if (stick) toBottom();
  else syncScroll();
}
new ResizeObserver(followOutput).observe(log);
const barsObs = new ResizeObserver(barsFit);
barsObs.observe($('top')); barsObs.observe($('bottom')); barsObs.observe(scroller);

// Message box: grows with its content up to 10 lines; the top-edge grip sets a manual minimum height.
let manualH = 0;
function autoResize() {
  const lh = parseFloat(getComputedStyle(input).lineHeight);
  const chrome = input.offsetHeight - input.clientHeight + 12; // border + 6px padding top/bottom
  const top = scroller.scrollTop; // the momentary 'auto' height can clamp the log's scroll position
  input.style.height = 'auto';
  const want = Math.min(input.scrollHeight + chrome - 12, 10 * lh + chrome);
  input.style.height = Math.max(want, manualH) + 'px';
  scroller.scrollTop = top;
}
input.addEventListener('input', () => { autoResize(); syncSend(); });
// clicking empty space in the box (e.g. the controls row) focuses the text area; controls keep their own behavior
$('row').addEventListener('mousedown', e => {
  if (e.target.closest('select, button, textarea, #slash')) return;
  e.preventDefault();
  input.focus();
});
const grip = $('grip');
grip.addEventListener('pointerdown', e => {
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  grip.classList.add('drag');
  const y0 = e.clientY, h0 = input.offsetHeight;
  const move = ev => { manualH = Math.max(0, Math.min(h0 + y0 - ev.clientY, window.innerHeight * 0.7)); autoResize(); };
  const up = () => { grip.classList.remove('drag'); grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
});
grip.addEventListener('dblclick', () => { manualH = 0; autoResize(); });

// Message age as elapsed time down to minutes ("<1m ago", "5m ago", "2h 5m ago", "1d 3h 5m ago"); refreshed every 30 s.
function ago(ts) {
  const min = Math.max(0, Math.floor((Date.now() - ts) / 60000));
  if (min < 1) return '<1m ago';
  const d = Math.floor(min / 1440), h = Math.floor(min % 1440 / 60), mm = min % 60;
  return (d ? d + 'd ' : '') + (d || h ? h + 'h ' : '') + mm + 'm ago';
}
// Age on the left, author and context size on the right. Older messages may have no context snapshot.
// The usage sits in its own span floated to the right edge of the column (.tsu in webview.css).
function tsFill(t) {
  t.textContent = ago(+t.dataset.ts);
  const u = document.createElement('span');
  u.className = 'tsu';
  const { author, used, win } = t.dataset;
  u.textContent = win ? `${author} | ${Math.round(100 * used / win)}% (${fmt(+used)} / ${fmt(+win)})` : author;
  t.prepend(u); // before the text: a float placed after it would drop to the next line when the text fills the row
}
setInterval(() => { for (const t of document.querySelectorAll('.ts[data-ts]')) tsFill(t); }, 30000);

function upsert(m) {
  let el = $('m' + m.idx);
  if (!el) { el = document.createElement('div'); el.id = 'm' + m.idx; log.appendChild(el); }
  const open = el.querySelector('details')?.open;
  el.className = 'msg ' + m.role + (m.rewound ? ' rewound' : '');
  el.innerHTML = m.html;
  if (open) { const d = el.querySelector('details'); if (d) d.open = true; }
  if (isFinding()) findSoon(); // keep the match list in step with new/updated output
  // user messages: the label is its own row above the box (id t<idx>), outside it
  let row = $('t' + m.idx);
  if (m.role !== 'user' || !m.ts) row?.remove();
  if (m.ts) {
    const t = m.role === 'user' ? (row || document.createElement('div')) : document.createElement('span');
    t.className = 'ts';
    t.dataset.ts = m.ts;
    t.dataset.author = m.role === 'user' ? 'User' : m.model || 'Model';
    if (m.ctx) { t.dataset.used = m.ctx.used; t.dataset.win = m.ctx.window; }
    tsFill(t);
    t.title = new Date(m.ts).toLocaleString();
    if (m.role === 'user') { t.id = 't' + m.idx; t.classList.add('userts'); if (!row) el.before(t); }
    else {
      // assistant text: the label on its own line above the first visible block
      // (skip non-visual elements the renderer may emit first, e.g. <style>/<link>, the hidden <span id="markdown-mermaid" aria-hidden> marker, and empty paragraphs; they would hide the real first paragraph)
      const first = [...el.children].find(c => !/^(STYLE|LINK|SCRIPT|META)$/.test(c.tagName) && !c.classList.contains('ts') && c.getAttribute('aria-hidden') !== 'true' && (c.tagName !== 'P' || c.textContent.trim() || c.querySelector('img, svg')));
      t.classList.add('blk'); // own line above the first visible block, whatever it is
      if (first) first.before(t); else el.prepend(t);
    }
  }
  if (m.role === 'user' && !m.rewound) {
    const bar = document.createElement('span');
    bar.className = 'acts';
    for (const [type, tip] of [['rewind', 'Rewind the conversation and file edits to just before this message'], ['fork', 'Fork a new chat from just before this message']]) {
      const b = document.createElement('button');
      b.textContent = type[0].toUpperCase() + type.slice(1);
      b.title = tip;
      b.onclick = () => vscode.postMessage({ type, idx: m.idx });
      bar.append(b);
    }
    el.append(bar);
  }
}
// The host opens files beside the chat and reveals folders in Explorer.
log.addEventListener('click', e => {
  const a = e.target.closest('a[data-file]');
  if (!a) return;
  e.preventDefault();
  vscode.postMessage({ type: 'open', file: a.dataset.file, line: +a.dataset.line || 1, col: +a.dataset.col || 1 });
});
// "Open diff" on an Edit block: the host opens VS Code's own diff editor for that message.
log.addEventListener('click', e => {
  const b = e.target.closest('button.dopen');
  const msg = b && b.closest('.msg');
  if (msg) vscode.postMessage({ type: 'diff', idx: +msg.id.slice(1) });
});
// During a turn, Send stays usable only for /btw (which runs alongside it).
let busy = false;
const isBtw = () => /^\/btw /i.test(input.value.trim());
const syncSend = () => { $('send').disabled = busy && !isBtw(); };
function setBusy(b) { busy = b; $('stop').disabled = !b; syncSend(); showAgent(); slashUpdate(); }
// Status line: the agent's current activity (left; plus how long it has been at it while busy) and other notes (right).
let agentMsg = { text: 'Ready', time: '', since: Date.now() };
const elapsed = ms => { const s = Math.floor(ms / 1000); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's'; };
// The timer has its own element, so the per-second tick never touches the agent text (selection, tooltip).
function showAgent() {
  $('stat').textContent = $('stat').title = agentMsg.text;
  showTimer();
}
function showTimer() { $('timer').textContent = busy ? elapsed(Date.now() - agentMsg.since) : agentMsg.time; }
setInterval(showTimer, 1000);
// Click the status line to expand it to the full text (up to 5 lines, then it scrolls); click again to collapse. Selecting text does not toggle.
$('status').addEventListener('click', () => { if (!String(getSelection())) $('status').classList.toggle('open'); });
const setNote = text => { $('note').textContent = $('note').title = text; };
const divider = () => { const d = document.createElement('span'); d.className = 'div'; return d; };
function setCtx(c) {
  const pct = Math.min(100, 100 * c.used / c.window);
  const p = document.createElement('span');
  p.textContent = pct.toFixed(0) + '%';
  const near = c.used / (c.limit || c.window); // colored by how close auto-compaction is
  if (near >= 0.9) p.className = 'crit'; else if (near >= 0.8) p.className = 'warn';
  const w = document.createElement('span'); w.className = 'total'; w.textContent = ' (' + fmt(c.used) + ' / ' + fmt(c.window) + ')';
  $('ctxlabel').replaceChildren(p, w);
  $('ctxwrap').title = (c.model || '') + ' - ' + c.used.toLocaleString() + ' tokens';
}
// Prompt cache countdown: the host sends the time left (null = unknown), the page counts down on its own clock.
// The selected model's cache (cacheEnd), and the end of the longest-lived cache of any other model (otherEnd): without a warm cache of
// its own, the next request on the selected model starts from scratch although another model's cache is still warm.
let cacheEnd = null, cacheTtl = null, otherEnd = null;
function showCache() {
  const left = cacheEnd === null ? null : cacheEnd - Date.now();
  const reset = !(left > 0) && otherEnd > Date.now();
  const name = document.createElement('span'); name.className = 'name';
  name.textContent = 'cache ' + (left === null && !reset ? 'unknown' : left > 0 ? 'warm' : 'cold');
  const ttl = cacheTtl ? (cacheTtl >= 3600e3 ? cacheTtl / 3600e3 + 'h' : Math.round(cacheTtl / 60e3) + 'm') : '';
  const grey = reset ? 'model changed' : [left > 0 ? Math.ceil(left / 60000) + 'm' : '', ttl].filter(Boolean).join(' / ');
  $('cache').replaceChildren(name, grey ? ' (' + grey + ')' : '');
  showSend(reset);
}
// Send button: "Send + Restart" when a new process is needed (provider / env changes), "(cache reset)" is added when the model change resets the cache.
let pendRestart = false, pendChanges = [];
function showSend(reset) {
  const b = $('send'), tips = [];
  if (pendRestart) tips.push('Restarts the process (resumes this session) to apply:\n' + pendChanges.join('\n'));
  if (reset) tips.push('The prompt cache belongs to the previous model: the next request is billed at full price (cache reset).');
  b.textContent = pendRestart ? (reset ? 'Send + Restart (cache reset)' : 'Send + Restart') : reset ? 'Send (cache reset)' : 'Send';
  b.title = tips.join('\n\n');
}
setInterval(showCache, 5000);
// Usage text with the "NN%" parts highlighted (odd split() items are the captured percentages).
function setRate({ text, title }) {
  const el = $('rate');
  const kids = [];
  text.split(' | ').forEach((part, n) => {
    if (n) kids.push(divider());
    part.split(/(\d+%)/).forEach((s, i) => {
      if (!(i % 2)) { if (s) kids.push(s); return; }
      const b = document.createElement('span'); b.className = 'pct'; b.textContent = s; kids.push(b);
    });
  });
  el.replaceChildren(...kids);
  el.title = title;
}

window.addEventListener('message', ({ data: m }) => {
  switch (m.type) {
    case 'init':
      findReset(); // the log is rebuilt from scratch
      vscode.setState({ chatId: m.chatId });
      for (const [k, opts] of Object.entries(m.options)) {
        if (!$(k)) continue; // thinking has no dropdown (set via claudeLite.defaultThinking)
        $(k).replaceChildren(...opts.map(([v, label]) => new Option(label, v)));
        $(k).value = m.settings[k] ?? '';
      }
      buildEfforts(undefined, m.settings.effort || '');
      setModel(m.settings.model || '');
      setAutowork(!!m.autowork);
      setProvider(m);
      log.innerHTML = '';
      $('asks').replaceChildren();
      m.asks.forEach(addAsk);
      m.messages.forEach(upsert);
      setBusy(m.busy);
      toBottom();
      break;
    case 'upsert': lockProvider(true); upsert(m); break;
    case 'busy': setBusy(m.busy); break;
    case 'pending': pendRestart = m.restart; pendChanges = m.changes; showCache(); break; // provider / env changes: the next send restarts the process
    case 'ask': addAsk(m); break;
    case 'askGone': $('ask_' + m.id)?.remove(); break;
    case 'prefill': input.value = m.text; autoResize(); syncSend(); input.focus(); break;
    case 'ctx': setCtx(m); break;
    case 'cache': cacheEnd = m.msLeft === null ? null : Date.now() + m.msLeft; cacheTtl = m.ttl; otherEnd = m.otherLeft === null ? null : Date.now() + m.otherLeft; showCache(); break;
    case 'agent': agentMsg = { text: m.text, time: m.time, since: Date.now() - m.age }; showAgent(); break;
    case 'note': setNote(m.text); break;
    case 'rate': setRate(m); break;
    case 'setting': if (m.key === 'model') setModel(m.value); else if (m.key === 'effort') { buildEfforts(undefined, m.value); setModel(curModel); } else $(m.key).value = m.value; break;
    case 'models': buildModels(m); cliCmds = m.commands || []; slashUpdate(); break;
    case 'autowork': setAutowork(m.on); break;
  }
});

// Permission card: the CLI wants to run a tool; the host answers it with the chosen decision.
function addAsk({ id, title, detail, canAlways }) {
  const card = document.createElement('div'), head = document.createElement('b'), body = document.createElement('pre'), btns = document.createElement('div');
  card.id = 'ask_' + id; card.className = 'ask'; btns.className = 'btns';
  head.textContent = title; body.textContent = detail;
  for (const [decision, text] of [['allow', 'Allow'], ['always', 'Always allow'], ['deny', 'Deny']]) {
    if (decision === 'always' && !canAlways) continue;
    const b = document.createElement('button');
    b.textContent = text;
    if (decision === 'allow') b.className = 'on';
    b.onclick = () => vscode.postMessage({ type: 'answer', id, decision });
    btns.append(b);
  }
  card.append(head, body, btns);
  $('asks').append(card);
}

// Provider dropdown (locked once the chat has messages) and what the provider's CLI supports.
function setProvider({ provider, label, caps, locked }) {
  $('provider').value = provider;
  const name = $('provider-name');
  name.textContent = label;
  name.dataset.provider = provider;
  lockProvider(locked);
  input.placeholder = 'Message ' + label + '...  (Enter = send, Shift+Enter = newline, Ctrl+F = find, / = commands)';
  $('cache').style.display = $('cache').previousElementSibling.style.display = caps.cache ? '' : 'none';
}
function lockProvider(locked) {
  const select = $('provider');
  if (select.disabled === locked) return;
  if (locked) {
    clearTimeout(wheelTimers.provider);
    if (ddSel === select) ddClose();
  }
  select.disabled = $('provider-picker').hidden = locked;
  $('provider-name').hidden = !locked;
}
$('provider').onchange = () => vscode.postMessage({ type: 'provider', value: $('provider').value });

// Autowork toggle: the host owns the global claudeLite.autowork setting; this only mirrors it.
function setAutowork(on) {
  const b = $('autowork');
  b.textContent = 'Autowork: ' + (on ? 'on' : 'off');
  b.className = on ? 'on' : '';
  b.title = on ? 'The agent is reminded as the context grows and compacts itself at clean points, then continues (click to turn off)'
    : 'Click to let the agent compact itself at clean points and continue by itself (settings: claudeLite.autowork*)';
}

// Keep hidden options so an active model still has its label and effort levels.
let curModel = '', models = null, hidden = new Set();
function modelOption(label, value) {
  const o = new Option(label, value === 'default' ? '' : value);
  o.hidden = o.disabled = hidden.has(label) || hidden.has(value);
  return o;
}
function buildModels({ state, list, error, hiddenModels }) {
  hidden = new Set(Array.isArray(hiddenModels) ? hiddenModels : []);
  models = list;
  const btn = $('refreshModels');
  btn.disabled = state === 'loading';
  btn.textContent = state === 'loading' ? 'Loading models...' : state === 'error' ? 'Models failed - retry' : 'Refresh Models';
  btn.className = state === 'error' ? 'warn' : '';
  btn.title = state === 'error' ? 'Model list fetch failed: ' + error
    : state === 'ok' ? list.length + ' models from the CLI - click to re-fetch'
    : 'Asking the CLI for its model list...';
  if (state === 'error') setNote('Could not fetch model list: ' + error);
  const sel = $('model');
  if (ddSel === sel) ddClose();
  sel.innerHTML = '';
  if (state !== 'ok') sel.add(new Option(state === 'loading' ? 'Loading models...' : 'Model list unavailable', ''));
  for (const m of list) {
    const o = modelOption(m.displayName || m.value, m.value);
    o.title = m.description || '';
    sel.add(o);
  }
  sel.add(new Option('Custom...', '__custom'));
  if (state !== 'loading') setModel(curModel); // while loading, the placeholder stays selected
}
function setModel(v) {
  const sel = $('model');
  if (![...sel.options].some(o => o.value === v)) {
    const base = v.replace(/\[1m\]$/i, ''), pinned = models?.find(m => m.value !== 'default' && (m.resolvedModel === base || m.value === base));
    const label = pinned ? pinned.displayName + v.slice(base.length) + (pinned.resolvedModel === base ? ' (pinned)' : '') : v + ' (custom)';
    sel.insertBefore(modelOption(label, v), sel.querySelector('[value="__custom"]'));
  }
  sel.value = curModel = v;
  sel.title = sel.selectedOptions[0]?.title || '';
  buildEfforts(models?.find(m => (m.value === 'default' ? '' : m.value) === v), $('effort').value);
}
// The effort options are the levels the CLI lists for the model (any listed level while the model is unknown, e.g. a custom one).
// The chosen value stays in the list even before the models arrive.
function buildEfforts(info, value) {
  const all = () => [...new Set((models || []).flatMap(m => m.supportedEffortLevels || []))];
  const levels = ['', ...(info && !info.supportsEffort ? [] : info?.supportedEffortLevels || all())];
  if (value && !levels.includes(value)) levels.push(value);
  const def = info?.defaultEffort ? `default (${info.defaultEffort})` : 'default';
  $('effort').replaceChildren(...levels.map(l => new Option(l || def, l)));
  $('effort').value = value;
}
$('model').addEventListener('change', () => {
  const v = $('model').value;
  if (v === '__custom') { $('model').value = curModel; vscode.postMessage({ type: 'customModel' }); return; }
  setModel(v);
  vscode.postMessage({ type: 'setting', key: 'model', value: v });
});
// Scroll wheel over a dropdown steps through its options (skipping disabled ones and "Custom...").
// The host is told once the wheel settles, so scrolling through options doesn't produce a note per step.
const wheelTimers = {};
for (const k of ['provider', 'model', 'effort', 'permissionMode']) {
  const sel = $(k);
  sel.addEventListener('wheel', e => {
    e.preventDefault();
    if (sel.disabled) return;
    // A hidden current model is still the starting point for scrolling.
    const opts = [...sel.options].filter(o => o.value !== '__custom' && (!o.disabled || o.selected));
    const i = opts.findIndex(o => o.value === sel.value) + Math.sign(e.deltaY);
    if (!e.deltaY || i < 0 || i >= opts.length) return;
    if (k === 'model') setModel(opts[i].value); else sel.value = opts[i].value;
    clearTimeout(wheelTimers[k]);
    wheelTimers[k] = setTimeout(() => sel.dispatchEvent(new Event('change')), 400);
  }, { passive: false });
}

function send() {
  if (!input.value.trim() || $('send').disabled) return;
  vscode.postMessage({ type: 'send', text: input.value });
  input.value = '';
  autoResize();
  syncSend();
}
$('send').onclick = send;
$('stop').onclick = () => vscode.postMessage({ type: 'stop' });
$('md').onclick = () => vscode.postMessage({ type: 'transcript' });
$('archive').onclick = () => vscode.postMessage({ type: 'archive' });
$('chats').onclick = () => vscode.postMessage({ type: 'pickChat' });
$('refreshModels').onclick = () => vscode.postMessage({ type: 'refreshModels' });
$('restart').onclick = () => vscode.postMessage({ type: 'restart' });
$('autowork').onclick = () => vscode.postMessage({ type: 'toggleAutowork' });
$('settings').onclick = () => vscode.postMessage({ type: 'settings' });
// top-right menu: opens on its button, closes on any item click, outside click or Escape
const menu = $('menu');
$('menubtn').onclick = e => { e.stopPropagation(); menu.hidden = !menu.hidden; };
menu.addEventListener('click', () => { menu.hidden = true; });
document.addEventListener('click', e => { if (!menu.contains(e.target)) menu.hidden = true; });
document.addEventListener('keydown', e => { if (e.key === 'Escape') menu.hidden = true; });
// ---------- slash command menu ----------
// Wrapper-handled commands first, then the CLI's list (models message). While a turn runs only /btw works.
const WRAPPER = [
  { name: 'btw', argumentHint: '<question>', description: 'Ask a side question without adding it to the conversation', busyOk: true },
  { name: 'fork', description: 'Fork a new chat from this conversation' },
  { name: 'rewind', description: 'Rewind the conversation and file edits to an earlier message' },
  { name: 'rename', argumentHint: '<name>', description: 'Rename this chat' },
];
let cliCmds = [], shown = [], sel = 0;
const slash = $('slash');
function slashUpdate() {
  const m = /^\/(\S*)$/.exec(input.value);
  const mine = new Set(WRAPPER.map(c => c.name));
  shown = m ? [...WRAPPER, ...cliCmds.filter(c => !mine.has(c.name))].filter(c => c.name.toLowerCase().startsWith(m[1].toLowerCase())) : [];
  sel = Math.min(sel, Math.max(0, shown.length - 1));
  slash.hidden = !shown.length;
  slash.replaceChildren(...shown.map((c, i) => {
    const d = document.createElement('div'), h = document.createElement('i');
    d.className = (i === sel ? 'sel ' : '') + (busy && !c.busyOk ? 'busy' : '');
    d.append('/' + c.name);
    h.textContent = [c.argumentHint, c.description].filter(Boolean).join(' - ');
    d.append(h);
    d.title = c.description || '';
    d.onmousedown = e => { e.preventDefault(); slashPick(i); };
    return d;
  }));
  slash.children[sel]?.scrollIntoView({ block: 'nearest' });
}
function slashPick(i) {
  input.value = '/' + shown[i].name + ' ';
  slashUpdate();
  autoResize(); syncSend(); input.focus();
}
input.addEventListener('input', () => { sel = 0; slashUpdate(); });
input.addEventListener('keydown', e => {
  if (!slash.hidden && !e.isComposing) {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); sel = (sel + step + shown.length) % shown.length; return slashUpdate(); }
    if (e.key === 'Escape') { e.preventDefault(); slash.hidden = true; return; }
    // Enter on an already-complete command name sends it as usual
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && input.value !== '/' + shown[sel].name)) { e.preventDefault(); return slashPick(sel); }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
for (const k of ['effort', 'permissionMode'])
  $(k).addEventListener('change', () => vscode.postMessage({ type: 'setting', key: k, value: $(k).value.trim() }));
// ---------- dropdown popup ----------
// The native <select> popup can't be styled (square, OS colors), so a click on a bottom-bar select opens our own list
// instead. The <select> stays the source of truth: picking sets its value and fires 'change', so everything above works.
const dd = document.createElement('div');
dd.id = 'dd'; dd.hidden = true;
document.body.appendChild(dd);
let ddSel = null;
const ddClose = () => { dd.hidden = true; ddSel = null; };
function ddOpen(sel) {
  ddSel = sel;
  dd.replaceChildren(...[...sel.options].filter(o => !o.hidden).map(o => {
    const d = document.createElement('div');
    d.textContent = o.textContent;
    if (sel.id === 'provider') d.dataset.provider = o.value;
    if (o.disabled) d.className = 'off';
    else {
      if (o.value === sel.value) d.className = 'cur';
      // one highlight: starts on the current option, follows the cursor, stays on the last hovered row
      d.onmouseenter = () => { dd.querySelector('.cur')?.classList.remove('cur'); d.classList.add('cur'); };
      d.onclick = () => {
        const changed = sel.value !== o.value;
        ddClose();
        if (changed) { sel.value = o.value; sel.dispatchEvent(new Event('change')); }
        sel.focus();
      };
    }
    return d;
  }));
  dd.hidden = false;
  const r = sel.getBoundingClientRect();
  dd.style.minWidth = r.width + 'px';
  dd.style.left = Math.max(4, Math.min(r.left, innerWidth - dd.offsetWidth - 4)) + 'px';
  const h = dd.offsetHeight;
  dd.style.top = (r.top - h - 4 >= 4 ? r.top - h - 4 : r.bottom + 4) + 'px'; // above the bar when it fits (the bar sits at the bottom)
  dd.querySelector('.cur')?.scrollIntoView({ block: 'nearest' });
}
for (const k of ['provider', 'model', 'effort', 'permissionMode']) {
  $(k).addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); // no native popup
    const same = ddSel === $(k) && !dd.hidden;
    ddClose();
    if (!same) { $(k).focus(); ddOpen($(k)); }
  });
}
document.addEventListener('mousedown', e => { if (!dd.hidden && !dd.contains(e.target) && e.target !== ddSel) ddClose(); }, true);
addEventListener('blur', ddClose);
addEventListener('resize', ddClose);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !dd.hidden) { e.stopPropagation(); ddClose(); } }, true);
// ---------- find bar ----------
// The page owns Ctrl+F: VS Code's built-in webview find widget cannot be used here (claudeLite.chat
// creates the panel with enableFindWidget: false) because hiding that widget focuses the webview, and
// that focus makes VS Code un-maximize the panel while this tab is the group's active editor.
// Matches are DOM ranges over the rendered log, painted with the CSS Custom Highlight API.
const findBar = $('find'), findInput = $('findinput'), findCount = $('findcount');
let findHits = [], findAll = null, findAt = -1, findTimer = 0;
const isFinding = () => findBar.classList.contains('on');

function findPaint() {
  if (findAll && findHits.length) {
    const cur = new Highlight();
    cur.priority = 1; // the current match over the other matches
    if (findAt >= 0) cur.add(findHits[findAt]);
    CSS.highlights.set('cl-found', findAll);
    CSS.highlights.set('cl-current', cur);
    findCount.textContent = (findAt + 1) + '/' + findHits.length;
  } else {
    CSS.highlights.delete('cl-found');
    CSS.highlights.delete('cl-current');
    findCount.textContent = '0/0';
  }
}
// Jumping to a match is our own scroll: keep the resize observer from re-pinning the view to the bottom.
function findScroll() {
  const r = findHits[findAt].getBoundingClientRect(), s = scroller.getBoundingClientRect();
  stick = false;
  scroller.scrollTop += r.top - s.top - s.height / 3;
  syncScroll();
}
// Every occurrence of the query in the rendered log (timestamps left out), case-insensitively.
function findCollect(q) {
  const hits = [], needle = q.toLowerCase(), walk = document.createTreeWalker(log, NodeFilter.SHOW_TEXT);
  for (let node; (node = walk.nextNode());) {
    if (node.parentElement.closest('.ts')) continue;
    const hay = node.data.toLowerCase();
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
      const r = new Range();
      r.setStart(node, i);
      r.setEnd(node, i + needle.length);
      hits.push(r);
    }
  }
  return hits;
}
// Like the built-in find, start at the first match that is not above the current scroll position.
function findFromHere() {
  const top = scroller.getBoundingClientRect().top;
  for (let i = 0; i < findHits.length && i < 500; i++) if (findHits[i].getBoundingClientRect().top >= top - 8) return i;
  return 0;
}
// jump = false (refresh after new output) keeps the current match and never moves the view.
function findRun(jump = true) {
  clearTimeout(findTimer);
  findTimer = 0;
  findHits = findInput.value ? findCollect(findInput.value) : [];
  findAll = findHits.length ? new Highlight() : null;
  if (findAll) for (const r of findHits) findAll.add(r);
  findAt = !findHits.length ? -1 : jump ? findFromHere() : Math.min(Math.max(findAt, 0), findHits.length - 1);
  findPaint();
  if (jump && findAt >= 0) findScroll();
}
const findSchedule = (ms = 80) => { clearTimeout(findTimer); findTimer = setTimeout(findRun, ms); };        // typing: wait for a pause
const findSoon = (ms = 80) => { if (!findTimer) findTimer = setTimeout(() => findRun(false), ms); };       // output: refresh at most this often
function findReset() {
  clearTimeout(findTimer);
  findTimer = 0;
  findBar.classList.remove('on');
  findHits = []; findAll = null; findAt = -1;
  findPaint();
}
function findOpen() {
  findBar.classList.add('on');
  findInput.focus();
  findInput.select();
  if (findInput.value) findRun(); // reopening a previous query keeps it
}
function findClose() { findReset(); input.focus(); }
function findStep(step) {
  if (!findHits.length) return;
  findAt = (findAt + step + findHits.length) % findHits.length;
  findPaint();
  findScroll();
}
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); findOpen(); }
  else if (e.key === 'Escape' && isFinding()) { e.preventDefault(); findClose(); }
});
// Mouse back/forward buttons never reach VS Code while the webview has focus; forward them as editor navigation.
// Use mousedown: when VS Code itself handles the press in another editor and reveals this tab, the release
// lands here as a stray mouseup, which would navigate a second time.
document.addEventListener('mousedown', e => {
  if (e.button === 3 || e.button === 4) { e.preventDefault(); vscode.postMessage({ type: 'navigate', back: e.button === 3 }); }
});
findInput.addEventListener('input', () => findSchedule());
findInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); } });
$('findprev').onclick = () => findStep(-1);
$('findnext').onclick = () => findStep(1);
$('findclose').onclick = findClose;

vscode.postMessage({ type: 'ready' });
autoResize();
input.focus();
