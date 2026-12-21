# Claude Lite

Minimal VS Code wrapper around the `claude` CLI (uses your logged-in subscription). Zero dependencies, no build step.

- **Chat tab**: a normal editor tab; responses render as markdown, your own messages show verbatim (newlines, indentation and `#` preserved); `Ctrl+F` finds text in it (every match highlighted yellow with black text, the current one orange; Enter / Shift+Enter step forward / back, Escape closes and returns to the message box).
- **Top bar**: Archive Current (archives the current chat and closes its tab), Chats, Refresh Models (the list is fetched from the CLI on start), a live context-usage bar with a prompt-cache countdown (`cache warm 4m` / `cache cold` / `cache unknown`; an estimate from the last response, since the CLI reports no expiry), 5h/7d rate-limit usage, and Open as .md (the chat's transcript).
- **Tool calls** (Bash, Read, Grep, ...) show their start time in the left margin (like user messages), and the duration once finished, e.g. `Bash ... (done, 3.2s)`.
- **Status line** (under the message box): on the left, only what the agent is doing (e.g. `Running Bash: Run the tests | 12s`, `Agent "Find tests": running Grep: ...`, background tasks still running after a turn). Claude continues on its own when a background task finishes, and the chat shows as busy again. Other messages (setting changes, warnings) appear right-aligned on the same line.
- **Bottom bar**: an info row (5h/7d usage, context bar, cache countdown), then caption-less model / effort dropdowns (hover for the name), and permission mode next to Send / Stop (scroll the mouse wheel over any dropdown to step through the options). The thinking budget has no dropdown; set `claudeLite.defaultThinking`. The top bar's Restart button restarts the claude process (needed only for cache-setting changes, see below).
- **Message box**: grows with what you type up to 10 lines; drag the top edge of the bottom panel to make it taller (double-click the edge to reset). The chat follows new output only while you are scrolled to the bottom.
- **Autowork** (the Autowork button next to Chats, global; settings `claudeLite.autowork`, `autoworkNudges`, `autoworkMaxRounds`): keeps the context small without you. The agent is told the rules with your first message after you switch it on and can read its live context usage from a small file. As the context passes each nudge percentage (default 20% and 25%) the chat reminds it, between tool calls, to wrap up; when work is left and it is at a clean point it ends its message with `[[compact+continue]]`, the chat runs `/compact` and tells it to continue with your last message as the task. A turn without the marker is simply finished. The hard limit stays the CLI's own auto-compact (30% by default). It stops after 10 rounds without a message from you or near the plan limit.
- **Slash command menu**: typing `/` opens a menu of the wrapper's commands plus the CLI's (including skills and custom commands). Up/Down select, Tab or Enter completes, Esc closes. While Claude is working only `/btw` runs; the others are greyed out.
- **Slash commands**: `/btw <question>` (side question, not added to the chat), `/fork` (copy the chat into a new tab), `/rename <name>` (also "Claude Lite: Rename Chat..."; new chats are named automatically after the first reply with one cheap haiku call, a manual name is never overwritten), `/rewind` (go back to before a message: it and everything after it stay visible, greyed out, but are no longer part of the conversation; also undoes the file edits Claude made with Edit/Write since then; changes made through Bash commands are not tracked). Hovering a user message shows **Rewind** and **Fork** buttons that do the same for that message (fork starts from just before it). Other commands such as `/compact` go to the CLI.
- **Edit diffs**: an Edit tool block shows a real diff in the chat (unchanged lines as context, removed/added lines colored with the theme's diff colors, changed words highlighted within a changed line). Hovering the diff shows an **Open diff** button that opens the change in VS Code's own diff editor beside the chat. The saved `.md` transcript keeps a plain ```` ```diff ```` block.
- **File links**: file paths in the output (relative, absolute, `~/`, with optional `:line[:col]` or `#L<line>`) become links that open the file beside the chat at that line. Only files that exist are linked; WSL paths (`/mnt/c/...`, `/home/...`) and Git Bash paths (`/c/...`) are mapped to Windows ones. A partial path such as `README.md` or `src/util.js` links to the most recent file with that name that the chat read or edited, falling back to the chat's working directory. Links are added when a message is complete, not while it streams.
- **History**: every chat is saved to `~/.claude-lite/chats/<id>.json` + `<id>.md`. Use `Claude Lite: Open Chat…`, `Search All Chats…`, or open the `.md` directly.

See [updates.md](updates.md) for notes on recent fixes and changes.

## Install
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
Then reload the VS Code window and run **Claude Lite: New Chat** (`Ctrl+Alt+N`).

## How it works
Each chat tab runs one `claude -p --input-format stream-json --output-format stream-json` process in the chat's cwd.
Model, effort and permission dropdowns change the running process immediately, even during a response; the CLI uses the new value from the next request on. If the CLI refuses a change, a warning appears and the dropdown goes back. Each model has its own prompt cache: switching to a model without a warm cache means the next request is billed at full price, shown as "cache cold (model changed)" and "Send (cache reset)" until you switch back or send. Switching back to a model whose cache is still warm hits it again. Only cache-TTL / auto-compact setting changes need a restart: the Send button then reads "Send + Restart" and the process is restarted with `--resume <session>` (the conversation carries over; background tasks are killed).
Thinking budget is passed via `MAX_THINKING_TOKENS`. Set `claudeLite.useWsl` to run claude inside WSL. `claudeLite.extraPrompt` (default empty) is appended to the system prompt of every chat; it applies when a chat's process next starts and is not used by `/btw`.


`claudeLite.idleCompact` (default on) compacts a context of at least `claudeLite.idleCompactMinTokens` (default 200k) about 54 minutes after the last request, just before the 1-hour prompt cache expires, so the summary is read from cache. It is skipped while a turn is running, if the timer fires over a minute late (e.g. the computer slept), or near a plan limit. Only applies with the 1-hour cache TTL.

`claudeLite.cacheTtl` (default `1h`; `5m` or `auto` = CLI decides) sets the prompt cache lifetime (`CLAUDE_CODE_PROMPT_CACHE_TTL`). `claudeLite.autoCompactPercent` (default `30`, 0 = CLI default) is the hard limit: the CLI auto-compacts when the context reaches that percent of the window (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`; it can only lower the CLI threshold). Both apply when a chat's process next starts (the Send button shows "Send + Restart"). A compaction adds a line to the chat ("Context compacted automatically (was 120k tokens)").

On startup the extension compares `claude --version` with the newest published version (npm registry, using the CLI's `autoUpdatesChannel`, `latest` in WSL mode) and warns if it is out of date. It never updates on its own: the warning's **Run claude update** button runs `claude update` in a terminal. Turn the check off with `claudeLite.checkForUpdates`.

Tools that need approval show a card above the message box with **Allow**, **Always allow** (saves the CLI's tool rule) and **Deny**. Changing the **perms** dropdown applies immediately to the running process (no restart); if the CLI refuses the switch a warning appears and the dropdown goes back. The CLI's `AskUserQuestion` tool is disabled (not supported yet).

## Login

**Login check**: before the model list is fetched, `claude auth status` is run. If you are logged out, a warning offers **Log in**, which opens a terminal running `claude auth login` (also the command "Claude Lite: Log in to Claude"). When that terminal closes, the model list is fetched again. No misleading "default model isn't in the list" warning appears while logged out.
