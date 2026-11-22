# Claude Lite — notes for agents editing this extension

A lightweight VS Code extension that wraps the `claude` CLI (Claude Code) so the user can chat with their subscription inside a normal editor tab. The extension exists because the official VS Code extension was giving the user trouble; keep this one **small and dependency-free**.

## Files

- `extension.js` - the extension host code. `webviewHtml()` loads the page from `media/` and fills in the CSP source and resource URIs.
- `media/webview.html`, `media/webview.css`, `media/webview.js` - the webview UI (plain files, no templating beyond `{{cspSource}}`, `{{css}}`, `{{js}}`). `install.ps1` lists them explicitly; add new files there.
- `package.json` — manifest: commands, keybinding, `claudeLite.*` settings.
- `install.ps1` — builds the `.vsix` by hand (a zip via .NET, no `vsce`) and runs `code --install-extension --force`.
- `README.md` — user-facing docs. Update it when you change features.

There is **no Node.js on the Windows side**, no `node_modules`, no bundler, no TypeScript. Do not add npm dependencies. If you need a library, find a way to do it with Node built-ins or VS Code APIs (e.g. markdown is rendered with the built-in `markdown.api.render` command).

- `extendMarkdownIt()` (exported through `activate()`'s return value, enabled by `markdown.markdownItPlugins` in package.json) lets `N. text` lines end a paragraph even when N is not 1. VS Code applies it to `markdown.api.render` and to the built-in preview, so the transcript `.md` files render the same in both. Untested against the real parser until reloaded; check a chat with `**Label**` directly followed by `4. item`.

- **KaTeX / headings**: `webviewHtml()` links VS Code's own `katex.min.css` (built-in `vscode.markdown-math` extension, `notebook-out/`, added to `localResourceRoots`; CSP has `font-src`) via `{{katex}}`. Without it the MathML copy of each formula shows up as a second garbled line and math is too small. `webview.css` copies the built-in preview's heading rules (h1/h2 divider). Not visually verified.

## Build, install, verify

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1   # then "Developer: Reload Window" in VS Code
```

- Syntax check (Node exists only in WSL):
  `wsl.exe -- bash -lc 'node --check extension.js; node --check media/webview.js'`
- Headless testing: write a throwaway script in the scratchpad/temp dir that stubs `require('vscode')` via `Module._load`, calls `activate()`, grabs a command (e.g. `claudeLite.newChat`) and drives the `ChatSession` by invoking the webview's `onDidReceiveMessage` handler with `{type:'send', text}` etc. Point `claudePath` at `the path to your claude executable` and `chatsDir` at the temp dir, and use `--model haiku`-cheap prompts. This exercises the real CLI end to end. Delete test dirs afterwards.
- You cannot see the webview UI. For layout/CSS changes, say plainly that it was not visually verified.

## Architecture

**One `claude` process per chat tab** (`ChatSession`), long-lived:

```
claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages
       [--append-system-prompt <claudeLite.extraPrompt>, only if set] [--model M] [--effort E] [--permission-mode P] [--resume <sessionId> | --resume <forkFrom> --fork-session]
       env MAX_THINKING_TOKENS=<n|0>
```

- `resumeArgs()` decides where a chat continues from (own session, or the fork/rewind source up to `resumeAt`); `start()`, `/btw` and `/fork` all use it. `onJsonLines()` is the one stream-json line reader.
- `spawnClaude(chat, args)` adds the per-chat settings and handles WSL mode (`wsl.exe --cd <cwd> -- bash -lc 'exec claude "$@"'`, passing env through `WSLENV`).
- User turns are written to stdin as `{"type":"user","message":{"role":"user","content":text}}`.
- `handle(ev)` consumes stdout events: `system/init` (session id), `stream_event` (text deltas → throttled re-render), `assistant` (final text / `tool_use` blocks), `user` (`tool_result` → updates the matching tool block), `result` (turn end, `permission_denials`; then a `get_context_usage` request is sent), `control_response` (`ctx` = exact context usage), `rate_limit_event` (5h / 7d utilization). Events with `parent_tool_use_id` (subagents) are ignored on purpose.
- **Changing model/effort/thinking does nothing immediately** (perms is the exception, see Permission mode below). `chat.applied` = the settings the process was last started with (set in `start()`, persisted); `syncPending()` diffs `chat.settings` against it and tells the webview (`pending`) to show "Send + Restart". `send()` kills the process only if they differ (and a process exists); `start()` then respawns with `--resume`. Notes compare against `applied`, not the previous dropdown value, and are cleared when the dropdown returns to the applied value.
- **Stop** sends a stream-json `control_request` `{subtype:"interrupt"}`; hard-kills after 3 s if ignored.
- **Context bar**: exact `totalTokens` / `maxTokens` from the CLI's `get_context_usage` control request, sent on the live process after every turn (`onContextUsage()`). While streaming, `setUsage()` only estimates (`input + cache_creation + cache_read + output` of the latest message) against the last known window; there is no guessed window, so the bar stays empty until the first turn completes.
- **Cache countdown** (`#cache`, right after the context label): the CLI reports no expiry, so `noteCache()` estimates it. Every main-thread `assistant` message with cache tokens sets `chat.cache = {ttl, until}`, with `until` = request SEND time (`reqAt`: user turn written, tool results received, else `message_start`) + TTL, like the official UI; TTL = 1h if `usage.cache_creation.ephemeral_1h_input_tokens` > 0, else 5m if `ephemeral_5m...` > 0, else the previous TTL. `compact_boundary` sets `until: 0` (cold). The host posts `cache` with `msLeft` (a duration, null = unknown; DeepSeek has no cache fields so stays unknown), the webview counts down and shows whole minutes. Same approach as the official extension.
- **Model list** comes from the CLI itself: `fetchModels()` spawns a process and sends a `control_request` `{subtype:"initialize"}`; the response's `models` array (value, displayName, resolvedModel, supportedEffortLevels…) feeds the dropdown (`fetchModels()` is a `controlRequest()`). **There is deliberately no hardcoded fallback list** — the user wants to see when the fetch fails (button turns into "Models failed - retry", error in tooltip/status). Don't reintroduce one or a cached list.
- `normalizeModel()` maps display names / resolved IDs to CLI values (keeps `[1m]` suffix); `checkDefaults()` / `warnDefaults()` validate the `claudeLite.default*` settings against the fetched list and the UI options, falling back to defaults with a warning.
- **Slash menu**: `#slash` above the message box, in webview.js. Lists `WRAPPER` (webview.js, keep in sync with the commands below) plus `commands` from the same `initialize` reply as the models (carried in the `models` message; absent under DeepSeek or on fetch failure, so only wrapper commands show, no fallback list). Opens only while the box is `/word`; busy greys out everything but `/btw`.
- **Slash commands handled by the wrapper** (everything else, e.g. `/compact`, is passed to the CLI):
  - `/btw <q>` — one-shot `claude -p --resume <sid> --fork-session --no-session-persistence --tools ""`; answer shown inline, never added to the real session. Allowed while a turn is running.
  - `/rename <name>` (and command `claudeLite.renameChat`) — sets `chat.titleSet`. `autoName()` runs after the first successful turn: one-shot haiku call (chat model under DeepSeek), title applied only if `!titleSet`; forks start with `titleSet: true`.
  - `/fork` — new chat with copied messages and `forkFrom = sessionId`; its first turn uses `--resume <forkFrom> --fork-session`.
  - `/rewind` — marks `chat.messages` from the target on as `rewound: true` (kept in the json/md/view, greyed out via `.msg.rewound`, "(rewound)" in the md headings, not offered by the next /rewind), then the next turn uses `--resume <sid> --fork-session --resume-session-at <resumeAt>`. Files are restored first: every process gets `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` (off by default in `-p` mode), each user turn is written to stdin with our own `uuid` (saved on the message), and rewind sends `control_request {subtype:"rewind_files", user_message_id: uuid}` through a short-lived `--resume <sid>` process (`controlRequest()`). Works across restarts and earlier rewinds/forks. Only Edit/Write changes are tracked, not Bash.
- **File links**: `ChatSession.html()` = `render()` + `linkPaths()`, which walks the rendered HTML's text (outside `<a>`) and scheme-less `<a href>`s, and turns paths that `hostPath()` resolves to an existing file into `<a data-file data-line data-col>`. `hostPath()` maps WSL/Git Bash paths to Windows (`/mnt/c`, `/c`, `/home` via `wsl.exe wslpath -w /`, cached) and Windows paths to `/mnt/c` when the host runs on Linux. The webview posts `open` on click.
- **Status line**: left = agent activity only (`agent(text)`; the webview appends the time spent in the current phase while busy), right = everything else (`note(text)`: setting changes, warnings, wrapper errors; cleared on send). Never put non-agent text in `agent()`. Tool calls show `toolLabel()` (`Running Bash: <description>`), subagent events (`parent_tool_use_id`) update only the status line (`onSubagent()`), `system/api_retry` and `system/status` are shown too; otherwise a stuck turn looks frozen. `stop()` and the `result` handler always clear `busy`, so the UI can't stay locked with Send disabled.
- **Background tasks**: a `result` does not mean the agent is finished. `system/background_tasks_changed` keeps `this.bg`; when a task finishes the CLI sends `task_notification` and then starts a new turn by itself (`system/init`, ..., another `result`). `handle()` sets `busy` again when such a turn starts. A pending setting change restarts the process only when the user clicks "Send + Restart", which kills any background tasks.
- **Permission prompts**: the long-lived process runs with `--permission-prompt-tool stdio`, so the CLI sends `control_request {subtype:"can_use_tool", tool_name, input, permission_suggestions}` and waits. `askPermission()` keeps it in `this.asks` and posts an `ask` card (shown in `#asks` above the options row); `answer()` replies with a `control_response` (`allow` + `updatedInput`, `deny` + `message`; "Always allow" adds the `addRules` suggestions as `updatedPermissions` - never the broader `setMode`/`addDirectories` ones). `control_cancel_request`, `result`, `kill()` and process exit clear the cards. `AskUserQuestion` is disallowed at spawn (`--disallowed-tools`; the deny branch here is only a fallback) because it needs its own UI. Other interactive CLI features (`/model` picker, etc.) still do not work in `-p` mode.
- **Permission mode is the one setting that changes live**: `applySetting()` sends `control_request {subtype:"set_permission_mode"}` (request id `mode_<mode>`); `chat.applied.permissionMode` is updated only when the CLI answers `success`, so a refusal leaves the normal "Send + Restart" diff in place. `--allow-dangerously-skip-permissions` is always passed at start, otherwise the CLI refuses a live switch to `bypassPermissions` (it does not enable bypass by itself).

### Webview protocol (`postMessage`)

- webview → host: `ready`, `send`, `stop`, `answer` (id, decision: allow | always | deny), `setting`, `customModel`, `archive`, `pickChat`, `refreshModels`, `settings`, `transcript`, `open` (file, line, col), `navigate` (back; mouse4/5 pressed in the page, run as editor back/forward)
- host → webview: `init` (includes pending `asks`), `ask` (id, title, detail, canAlways), `askGone` (id), `upsert` (idx, role, rendered html), `busy`, `pending` (restart, changes), `ctx`, `cache` (msLeft), `agent` (text, age in ms - never an absolute timestamp, the webview clock can differ from the host's), `note`, `rate`, `setting` (key, value - host-side changes, e.g. model normalized or unsupported effort reset), `models`, `prefill`

Messages are addressed by index in `chat.messages`; `upsert` creates or replaces the element `#m<idx>`.

## Storage

- Default `~/.claude-lite/chats/` (setting `claudeLite.chatsDir`). Per chat: `<id>.json` (source of truth: title, cwd, sessionId, forkFrom, settings, context, messages `{role: user|assistant|tool|info|btw, md}`) and `<id>.md` (regenerated readable transcript, used by Search All Chats).
- Archived chats live in `archive/` under the same dir. Delete removes only these files, never the CLI's own sessions in `~/.claude/projects/`.
- A chat must resume from its original `cwd` and in the same mode (Windows vs WSL), because CLI sessions are stored per project dir and per environment.
- Chat ids use local time: `YYYYMMDD_HHMMSS_xxxx`.

## UI conventions (user preferences — keep them)

- **No emoji or special characters anywhere in UI text** (buttons, status, info messages, transcripts): ASCII only. Use words ("Settings", "(done)", "Error:", "Warning:"), `...` not `…`, `-` not `—`, `|` as separator. No codicons in status bar text either. Exception: QuickPick item buttons (archive/trash/unarchive), which VS Code only allows as icons.
- All corner radii are **5px**.
- Use VS Code theme variables (`--vscode-*`) for every color; dividers use `--vscode-foreground`. The only exception is the find bar's highlights (`--find-all` yellow / `--find-cur` orange / `--find-fg` black text, set on `body` in webview.css): a theme's find/chart colors read as muted tan or brown in many themes, so those stay fixed.
- Top bar: `Chats` (then a spacer) | `Archive` | `Settings` menu (far right; a dropdown, `#menu`, holding Settings, Refresh Models, Restart, DeepSeek, Open as .md; closes on item click, outside click or Escape). Every top-bar item uses the same 22px height + line-height so text baselines line up — preserve this when adding items. All buttons share one flat style (secondary colors, 22px); selects are 22px too. The log and the bottom panel share one centered column width (`--col`). In the usage text only the `NN%` parts are full foreground color (`.pct`).
- Page layout: `#scroller` (the only scrolling element; wraps `#log`) fills the whole page (`position: absolute; inset: 0`), and `#top`, `#find` (hidden until Ctrl+F) and `#bottom` float over it as absolutely positioned bars. Its `padding-top`/`padding-bottom` come from `--top-h`/`--bot-h`, which `barsFit()` in webview.js measures with a ResizeObserver (bar height + 16px); without that padding the first/last messages would hide behind the bars. `scrollbar-gutter: stable both-edges` keeps the log centered on the full width; the bars are `100% - 30px` wide (15px per side = 3 + 9px scrollbar + 3, fixed because measuring the scrollbar gave too much) so they clear the scrollbar and stay centered. Timestamps are elapsed-time labels (`ago()` in webview.js, "2h 5m ago", refreshed every 30 s; absolute time in the tooltip): inline at the start of an assistant message's first paragraph, a separate row above the box for user messages (`#t<idx>`) - no side margin is reserved.
- Bottom bar: an info row (`#info`: 5h/7d usage `#rate`, context bar, context label, cache countdown), then the message box (`#row` draws the background/border and the textarea inside is bare) whose last row `#opts` holds the model and effort dropdowns, a `.gap` spacer, then perms + Send/Stop (uniform 6px spacing, no per-item margins; the caret cannot reach it); status line below. There is no thinking dropdown (only `claudeLite.defaultThinking`). The top bar's `Restart` button (after Refresh Models) posts `restart` -> `kill()`; the next send respawns with the current settings (refused while busy). The box auto-grows to 10 lines (`autoResize()`); `#grip` on the panel's top edge sets a manual minimum height (the native textarea resize corner is disabled because it can only grow downward).
- Auto-scroll: `stick` is updated on user scroll events; new output and layout changes scroll to the bottom only while `stick` is true.
- Status bar: `ctx NN%` and `5h NN% | resets in ... | 7d ...` (refreshed every minute; usage cached in `globalState`).
- Enter sends, Shift+Enter newline; Ctrl+F opens the find bar the page implements itself (`#find` in webview.js, CSS Custom Highlight API) - VS Code's own webview find widget stays disabled, see Gotchas.

## Gotchas

- **Never re-enable `enableFindWidget` on the chat panel.** It keeps a find widget attached to the webview, and `OverlayWebview.release()` (called when the webview's editor pane is hidden) hides that widget with `retainContextWhenHidden: true`; the hide focuses the webview element, the editor group gets focus back, and VS Code's layout service then un-maximizes the panel. Net effect: with a chat tab as the active editor, "Toggle Maximized Panel" (and the panel's Maximize button) does nothing, while the panel is collapsed it only opens partially - the chat page's own find bar (`#find`) exists to avoid needing that option. `retainContextWhenHidden: true` is what keeps the page (scroll position, open tool blocks, streaming render) alive while the tab is hidden, so it is not the thing to drop.
- When editing with `sed` from Git Bash, character classes containing multibyte characters (e.g. `[“”]`) match individual bytes and corrupt other UTF-8 text. Prefer the Edit tool for anything non-ASCII.
- The webview script is a plain file now, so regexes need no extra escaping. The page has no host-side `${...}` interpolation; the effort/thinking/perms options come from `CHOICES`/`LABELS` in extension.js via `init` (package.json repeats the values as setting enums).
- Thinking is controlled with `MAX_THINKING_TOKENS` (0 = off); there is no CLI flag for it. Effort uses `--effort low|medium|high|xhigh|max`.
- Check `claude --help` for current flags before relying on new ones; the CLI evolves quickly.
- Bump `version` in `package.json` only if you want a new vsix file name; `install.ps1` uses `--force`, so reinstalling the same version works.

## Cache TTL and auto-compact settings

- `claudeLite.cacheTtl` (1h default | 5m | auto) -> env `CLAUDE_CODE_PROMPT_CACHE_TTL` (omitted for auto and under DeepSeek); `claudeLite.autoCompactPercent` (50 default, 0 = off) -> `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (only lowers the CLI's own threshold). Both set in `spawnClaude()` and added to the WSLENV `forward` list. Changes bump `cacheEnvRev`; `syncPending()` compares it with `chat's appliedCacheRev` and shows "Send + Restart".
- No wrapper-side compaction fallback by design. The `compact_boundary` info line says automatic/manual and the previous size when the CLI's `compact_metadata` provides them.
- **Idle compaction** (`claudeLite.idleCompact`, default on; `idleCompactMinTokens`, default 200000, floor 100000): the CLI's own idleCompaction is NOT active (it arms only for attended entrypoints like `claude-vscode`; ours is `sdk-cli`, and changing the entrypoint also changes telemetry/attribution and other behaviors - deliberately not done). `noteCache()` -> `armIdleCompact()` sets a timer for send time + 0.9 x TTL (1h TTL only); `idleCompact()` re-checks everything when it fires and skips if: off, **fired more than 60 s late (sleep/suspend - cache probably cold; shows a note)**, busy / permission prompt / rewind in progress, cache renewed since arming, context below the minimum, or 5h/7d usage >= 95%. Otherwise it writes `/compact` to stdin (no user bubble); `compact_boundary` then logs "Context compacted while idle, before the prompt cache expired (was Nk tokens)". The timer is cleared by `setBusy(true)` and `kill()`. Verified headless against the real CLI (skips and the compaction itself); the real 54-minute wait was not.
