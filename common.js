// Helpers shared by the extension and both backends (claude.js, codex.js).
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const cfg = () => vscode.workspace.getConfiguration('claudeLite');

// npm installs codex on Windows as a .cmd shim, which spawn() cannot run: find the native exe inside the package.
function codexExe(cmd) {
  if (process.platform !== 'win32' || /\.exe$/i.test(cmd)) return cmd;
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const exe = `vendor/${arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc/bin/codex.exe`;
  const pkg = `codex-win32-${arch}`;
  const dirs = /[\\/]/.test(cmd) ? [path.dirname(cmd)] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    const found = ['codex.exe', `node_modules/@openai/codex/node_modules/@openai/${pkg}/${exe}`, `node_modules/@openai/${pkg}/${exe}`]
      .map(f => path.join(d, f)).find(f => fs.existsSync(f));
    if (found) return found;
  }
  return cmd;
}

// `bash -lc` is not interactive, so .bashrc does not load nvm: without this an nvm-installed CLI is missed and WSL's PATH falls
// through to the Windows shim under /mnt/c.
const NVM = '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; ';

// The command line for a provider CLI (`claude` / `codex`), directly on Windows or through `wsl.exe` when claudeLite.useWsl is on.
// `forward` lists env vars the child needs (WSL only passes on what WSLENV names). Returns { cmd, args, cwd, env }.
function cliCmd(bin, args, { cwd, env = process.env, forward = [] } = {}) {
  if (!cfg().get('useWsl')) {
    const cmd = cfg().get(`${bin}Path`) || bin;
    return { cmd: bin === 'codex' ? codexExe(cmd) : cmd, args, cwd, env };
  }
  return {
    cmd: 'wsl.exe',
    // wsl.exe drops the positional args after `bash -lc <cmd>`, so the quoted args go inside the command string
    args: [...(cwd ? ['--cd', cwd] : []), '--', 'bash', '-lc', `${NVM}exec ${[bin, ...args].map(a => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ')}`],
    cwd: undefined,
    env: { ...env, WSLENV: [env.WSLENV, ...forward].filter(Boolean).join(':') },
  };
}

function spawnCli(bin, args, opts = {}) {
  const c = cliCmd(bin, args, opts);
  const p = cp.spawn(c.cmd, c.args, { cwd: c.cwd, env: c.env, windowsHide: true });
  // A missing cwd makes spawn fail with a misleading "spawn claude ENOENT"; say what is really wrong.
  // Registered first, so the callers' 'error' handlers see the corrected message.
  if (c.cwd && !fs.existsSync(c.cwd)) p.on('error', e => { e.message = `working directory does not exist: ${c.cwd}`; });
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

// Runs a CLI to completion (version, login status, ...): resolves { err, out }.
const runCli = (bin, args) => {
  const c = cliCmd(bin, args);
  return new Promise(resolve => cp.execFile(c.cmd, c.args, { windowsHide: true, timeout: 30_000 }, (err, out, errOut) => resolve({ err, out: out || '', errOut: errOut || '' })));
};

// Maps an alias / ID / display name ("Opus 5.5") to the CLI's value. ok=null means "can't tell yet" (list not loaded).
function normalizeModel(models, v) {
  v = (v || '').trim();
  if (!v) return { value: '', ok: true, info: models.list.find(x => x.value === 'default') };
  if (models.state !== 'ok') return { value: v, ok: null };
  // Match the list verbatim first: some entries carry a [1m] suffix in their value already (the CLI's own
  // Fable), and the suffix handling below would strip it and never find them.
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

module.exports = { cfg, cliCmd, spawnCli, onJsonLines, runCli, normalizeModel, supportsEffort };
