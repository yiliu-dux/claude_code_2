# Claude Lite

Minimal VS Code wrapper around the `claude` and `codex` CLIs (uses your logged-in subscriptions). Zero dependencies, no build step.

- **Chat tab**: a normal editor tab; responses render as markdown, your own messages show verbatim (newlines, indentation and `#` preserved); `Ctrl+F` finds text in it (every match highlighted yellow with black text, the current one orange; Enter / Shift+Enter step forward / back, Escape closes and returns to the message box).
- **Top bar**: Archive Current (archives the current chat and closes its tab), Chats, Refresh Models (the list is fetched from the CLI on start), a live context-usage bar with a prompt-cache countdown (`cache warm 4m` / `cache cold` / `cache unknown`; an estimate from the last response, since the CLI reports no expiry), 5h/7d rate-limit usage, and Open as .md (the chat's transcript).
- **LaTeX** in chat replies and VS Code's Markdown preview supports `\( ... \)` and `$...$` for inline math, plus `\[ ... \]` and `$$...$$` for display math. For multiline equations, put `\[` and `\]` on separate lines.
- **Tool calls** (Bash, Read, Grep, ...) show their start time in the left margin (like user messages), and the duration once finished, e.g. `Bash ... (done, 3.2s)`.
- **Status line** (under the message box): on the left, only what the agent is doing (e.g. `Running Bash: Run the tests | 12s`, `Agent "Find tests": running Grep: ...`, background tasks still running after a turn). Claude continues on its own when a background task finishes, and the chat shows as busy again. Other messages (setting changes, warnings) appear right-aligned on the same line.
- **Bottom bar**: an info row (5h/7d usage, context bar, cache countdown), then caption-less model / effort dropdowns (hover for the name), and permission mode next to Send / Stop (scroll the mouse wheel over any dropdown to step through the options). The thinking budget has no dropdown; set `claudeLite.defaultThinking`. The effort list shows the model's default level, e.g. "default (medium)". The top bar's Restart button restarts the claude process (needed only for cache-setting changes, see below).
- **Message box**: grows with what you type up to 10 lines; drag the top edge of the bottom panel to make it taller (double-click the edge to reset). Scroll up to pause automatic scrolling while you read. Scroll back down or click **Jump to bottom** above the message box to resume following new output.
- **Autowork** (the Autowork button next to Chats, global; settings `claudeLite.autowork`, `autoworkNudgeTokens`, `codexAutoworkNudgeTokens`, `autoworkMaxRounds`): keeps the context small without you. The agent is told the rules with your first message after you switch it on and can read its live context usage from a small file. As the context passes each nudge size (default 200k tokens for both providers) the chat reminds it, between tool calls, to wrap up; when work is left and it is at a clean point it ends its message with `[[compact+continue]]`, the chat runs `/compact` and tells it to continue with your last message as the task. A turn without the marker is simply finished. The hard limit stays the CLI's own auto-compact (250k tokens by default for both). It stops after 10 rounds without a message from you or near the plan limit.
- **Slash command menu**: typing `/` opens a menu of the wrapper's commands plus the CLI's (including skills and custom commands). Up/Down select, Tab or Enter completes, Esc closes. While Claude is working only `/btw` runs; the others are greyed out.
- **Slash commands**: `/btw <question>` (side question, not added to the chat), `/fork` (copy the chat into a new tab), `/rename <name>` (also "Claude Lite: Rename Chat..."; see **Titles** below for automatic naming), `/rewind` (go back to before a message: it and everything after it stay visible, greyed out, but are no longer part of the conversation; also undoes the file edits Claude made with Edit/Write since then; changes made through Bash commands are not tracked). Hovering a user message shows **Rewind** and **Fork** buttons that do the same for that message (fork starts from just before it). Other commands such as `/compact` go to the CLI.
- **Edit diffs**: an Edit tool block shows a real diff in the chat (unchanged lines as context, removed/added lines colored with the theme's diff colors, changed words highlighted within a changed line). Hovering the diff shows an **Open diff** button that opens the change in VS Code's own diff editor beside the chat. The saved `.md` transcript keeps a plain ```` ```diff ```` block.
- **File and folder links**: file paths in the output (relative, absolute, `~/`, with optional `:line[:col]` or `#L<line>`) become links that open the file beside the chat at that line. Folder links reveal the folder in VS Code Explorer. For folders outside the workspace, Claude Lite offers to open a new VS Code window. Only existing paths are linked; WSL paths (`/mnt/c/...`, `/home/...`) and Git Bash paths (`/c/...`) are mapped to Windows ones. A partial path such as `README.md` or `src/util.js` links to the most recent file with that name that the chat read or edited, falling back to the chat's working directory. Links are added when a message is complete, not while it streams.
- **History**: every chat is saved to `~/.claude-lite/chats/<id>.json` + `<id>.md`. Use `Claude Lite: Open Chat…`, `Search All Chats…`, or open the `.md` directly.
- **Bulk deletion**. In the Chats picker or its archived view, click the **Delete chats older than...** clock button. Enter a positive whole number of days since the chat was last updated, then confirm the number of chats to delete from that view.

## Providers: Claude and Codex

The dropdown left of the model dropdown (click or scroll wheel) picks the provider for a new chat (default from `claudeLite.provider`). Claude appears in the theme's orange and Codex in its blue. Once the chat has messages, the dropdown becomes a plain provider label. Chats made before provider selection existed are Claude chats. Message context snapshots show `User` or the model name when recorded. Each chat has its own backend process:

- **Claude**: `claude -p` stream-json, as described below.
- **Codex**: one `codex app-server` (JSON-RPC over stdio) per chat, one Codex thread per chat. Uses your Codex login (the Login button runs `codex login`). Set `claudeLite.codexPath` if `codex` is not on PATH.

Both share the same UI: models, effort, perms, approval cards, `/btw`, `/fork`, `/rewind`, `/compact`, autowork, auto titles, context bar and usage. The Settings page has a section per provider: new chats start with `claudeLite.defaultModel` / `defaultEffort` or `codexDefaultModel` / `codexDefaultEffort` (model defaults: Sonnet 5.6 and GPT-6.2-Sol); `defaultPermissionMode` is shared. The context percentage turns yellow at 80% and red at 90% of the auto-compact point. Autowork is on by default.

Differences for Codex:
- Perms: **auto_review** (a reviewer agent decides what may leave the workspace sandbox) and **read-only** (read-only sandbox; you are asked). Claude chats have **auto** and **plan**. There is no bypass mode.
- The cache countdown assumes `claudeLite.codexCacheTtl` (default 30m); Codex reports no lifetime and cannot be asked for one. No idle compaction, no thinking budget.
- `/rewind` and `/fork` use `thread/fork`. Files are NOT restored on rewind (Codex has no file checkpoints); the chat says so.
- `/compact` is handled by the extension (`thread/compact/start`). Autowork nudges use `turn/steer`.
- Usage shows the account's rate-limit windows (e.g. 30d on the free plan).
- `claudeLite.codexAutoCompactTokens` (`model_auto_compact_token_limit`) and `claudeLite.extraPrompt` (developer instructions) apply too. As with Claude, a change shows "Send + Restart".
- "Always allow" on a permission card lasts for the Codex session only; on Claude it saves the CLI's suggested rule.
- Subagents show in the status line, and spawning one adds an Agent block.

**Hide models** in VS Code Settings under Claude Lite > General > Hidden Models, or add `"claudeLite.hiddenModels": ["Opus 5.5", "haiku"]` to `settings.json`. Each entry must match a full display name or CLI value exactly, including case. The dropdown and scroll wheel skip matches in both providers immediately. Defaults stay unchanged, and a chat using a hidden model keeps showing its name until you switch models.

**Effort levels** in the dropdown are the ones the CLI lists for the selected model.

**Titles** use `claudeLite.titleModel` for Claude (default `haiku`) and `claudeLite.codexTitleModel` for Codex (default `gpt-5.6-luna`). Enter a dropdown name such as `Haiku 5.5` or `GPT-6.1 Terra`. Claude Lite looks up the ID in the provider's model list, including hidden models. You can also enter an ID or Claude alias, or leave the setting blank for the CLI default. If no match is available, the setting goes to the CLI as entered.

Claude Lite suggests a title from the first message and revisits it after the first successful reply. If naming fails, the chat keeps its current title and shows the error in a System message. A manual rename takes precedence.

**WSL**: `claudeLite.useWsl` runs both CLIs inside WSL (nvm is loaded first, if present). Each must be installed there (`npm i -g @openai/codex` for Codex); the Windows npm shim reached through /mnt/c does not work.

## Shared instructions and memory (optional setup)

Not part of the extension: a way to give both CLIs, on Windows and in WSL, one global instruction file and one memory folder. Below, `<shared>` is any synced folder (e.g. in Google Drive) holding `CLAUDE.md`; in WSL use its `/mnt/c/...` path.

**Read by default**

| | Claude Code | Codex |
|---|---|---|
| Global | `~/.claude/CLAUDE.md` (also `~/.claude/rules/*.md`) | `~/.codex/AGENTS.md` (`AGENTS.override.md` wins) |
| Project | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` in the cwd and its parents; subfolders when files there are used | one file per folder from the git root to the cwd: `AGENTS.override.md`, else `AGENTS.md`, else a fallback name |
| The other tool's file | `AGENTS.md`, only if there is no project `CLAUDE.md` (v2.1.277+) | `CLAUDE.md`, only with the setting below |

`~` is `%USERPROFILE%` on Windows and `$HOME` in WSL; the two are separate, so each needs its own link.

**Global file** (symlinks everywhere, so an edit through any of these paths changes the shared file; remove or merge an existing file at the link path first)

| Where | How |
|---|---|
| Claude, Windows | in an **administrator** PowerShell: `New-Item -ItemType SymbolicLink -Path $env:USERPROFILE\.claude\CLAUDE.md -Target <shared>\CLAUDE.md` |
| Claude, WSL | `ln -s <shared>/CLAUDE.md ~/.claude/CLAUDE.md` |
| Codex, Windows | in an **administrator** PowerShell: `New-Item -ItemType SymbolicLink -Path $env:USERPROFILE\.codex\AGENTS.md -Target <shared>\CLAUDE.md` |
| Codex, WSL | `ln -s <shared>/CLAUDE.md ~/.codex/AGENTS.md` |

**Settings** (on each side)

`~/.codex/config.toml`, above the first `[table]`:

```toml
project_doc_fallback_filenames = ["CLAUDE.md"]
project_doc_max_bytes = 65536   # default 32 KiB
```

`~/.claude/settings.json`: `"autoMemoryEnabled": false`. Codex memories are off by default.

**Memory**: with the built-in memory off, say in the global file where memories go (e.g. `<shared>/memory/<project folder name>/MEMORY.md`, read at the start of work). Keep that file short and point to topic files, read only when needed. This is an instruction the agents follow, not something enforced; Codex asks for approval to write outside the workspace and cannot write in read-only mode.

## Install
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
Then reload the VS Code window and run **Claude Lite: New Chat** (`Ctrl+Alt+N`).

## How it works
Each chat tab runs one `claude -p --input-format stream-json --output-format stream-json` process in the chat's cwd.
Model, effort and permission dropdowns change the running process immediately, even during a response; the CLI uses the new value from the next request on. If the CLI refuses a change, a warning appears and the dropdown goes back. Each model has its own prompt cache: switching to a model without a warm cache means the next request is billed at full price, shown as "cache cold (model changed)" and "Send (cache reset)" until you switch back or send. Switching back to a model whose cache is still warm hits it again. Only cache-TTL / auto-compact setting changes need a restart: the Send button then reads "Send + Restart" and the process is restarted with `--resume <session>` (the conversation carries over; background tasks are killed).
Thinking budget is passed via `MAX_THINKING_TOKENS`. Set `claudeLite.useWsl` to run claude inside WSL. `claudeLite.extraPrompt` (default empty) is appended to the system prompt of every chat; it applies when a chat's process next starts and is not used by `/btw`.


`claudeLite.idleCompact` (default on) compacts a context of at least `claudeLite.idleCompactMinTokens` (default 150k) about 54 minutes after the last request, just before the 1-hour prompt cache expires, so the summary is read from cache. It is skipped while a turn is running, if the timer fires over a minute late (e.g. the computer slept), or near a plan limit. Only applies with the 1-hour cache TTL.

`claudeLite.cacheTtl` (default `1h`; `5m` or `auto` = CLI decides) sets the prompt cache lifetime (`CLAUDE_CODE_PROMPT_CACHE_TTL`). `claudeLite.autoCompactTokens` (default `250000`, 0 = CLI default) is the hard limit: the CLI auto-compacts when the context reaches that many tokens (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, set 33k higher; minimum 67000, and a smaller model window wins). Both apply when a chat's process next starts (the Send button shows "Send + Restart"). A compaction adds a line to the chat ("Context compacted automatically (was 120k tokens)").

On startup the extension compares `claude --version` and `codex --version` with the newest published versions (npm registry; Claude follows the CLI's `autoUpdatesChannel`, `latest` in WSL mode) and warns if one is out of date. It never updates on its own: the warning's **Run claude update** / **Run codex update** button runs that command in a terminal. Close Codex chats first (top-bar Restart), since Windows cannot replace a running `codex.exe`. Turn the check off with `claudeLite.checkForUpdates`.

Tools that need approval show a card above the message box with **Allow**, **Always allow** (saves the CLI's tool rule) and **Deny**. Changing the **perms** dropdown applies immediately to the running process (no restart); if the CLI refuses the switch a warning appears and the dropdown goes back. The CLI's `AskUserQuestion` tool is disabled (not supported yet).

## Login

**Login check**: before the model list is fetched, `claude auth status` is run. If you are logged out, a warning offers **Log in**, which opens a terminal running `claude auth login` (also the command "Claude Lite: Log in to Claude"). When that terminal closes, the model list is fetched again. No misleading "default model isn't in the list" warning appears while logged out.
