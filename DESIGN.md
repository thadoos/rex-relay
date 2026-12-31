# Relay orchestrator - design

Date: 2026-12-14. Status: draft, awaiting approval. Target: Claude Code 2.1.346, Rex 1.0.1, macOS.

## Why

One chat window ("me") for all coding work across several repos. I talk to the relay. Workers do the work, each in its own Rex tab, so I can watch them and answer their permission prompts there.

## Goals

1. The relay session is my only chat window.
2. It passes my instructions to workers verbatim and shows their replies verbatim, labeled by worker.
3. It starts and closes workers when I ask.
4. Workers start only in repos I registered.
5. Workers do all codebase work, git included. The relay reads no code and runs only the commands I ask for.

## Non-goals

- Answering worker permission prompts from the relay. I answer them in the worker's tab.
- Hard confinement of workers to their repo (the registry limits where a worker starts, not what it can touch).
- Background sessions (`claude --bg`), agent teams, Agent SDK app. Considered and rejected (see Approaches).
- Resuming closed workers through the relay (I can run `claude --resume <name>` myself).

## Anti-goals (failure even if it works)

- The relay approving anything for me, by any path, including typing into a worker's terminal.
- The relay running shell commands I did not ask for, or using git or reading files on its own.
- Instructions altered on the way (quoting, truncation, rewording). Enforced by the relay prompt only; the model copies text faithfully. No mechanical guarantee (my decision).

## Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| Draft: relay with Bash limited to a `ccr` script + regex guard hook, workers via `claude --bg` | Guard is fragile (passed `--flag` instructions, `stop --all`; crash = allow), apostrophes banned, approvals need `claude attach`, bg sessions isolate into worktrees and stop after ~1h idle | Rejected |
| Agent SDK app | Approvals in one window, but I build and maintain a UI, workers invisible to `claude agents`, auth may need an API key | Rejected |
| Agent view / agent teams | Agent view: no routing, approvals need attach. Teams: experimental, different repos undocumented | Rejected |
| **MCP relay + Rex tabs** (chosen) | Relay has no Bash, only typed tools; workers are normal interactive sessions in Rex tabs I can see and approve in | **Chosen by me** |

## Components

All under `~/.claude/relay/` unless noted.

1. **MCP server** `server/` - TypeScript on Node (official `@modelcontextprotocol/sdk`), stdio. Launched by absolute Node path (Node comes from nvm). Exposes tools `repos`, `start`, `sessions`, `logs`, `stop`. Runs subprocesses with argument arrays only, never a shell.
2. **Registry** `repos.json` - `{ "<name>": { "path": "<absolute real path>", "desc": "<optional>" } }`. Name pattern `^[A-Za-z0-9_][A-Za-z0-9_-]*$`. Descriptions are optional and never auto-generated (a wrong guess would make routing confidently wrong).
3. **Registry CLI** `bin/relay-repos` (symlinked onto PATH), only I run it, not exposed to the relay:
   - `add [path] [--name <name>] [--desc <text>]` - path defaults to `.`; resolves to the git root if inside a repo, else the folder itself. Name defaults to the folder's name, with characters outside the name pattern replaced by `-`. Refuses a taken name or an already-registered path, and suggests `--name`. Prints what it registered.
   - `rm [name]` - name defaults to the entry for the current folder's repo.
   - `desc [name] <text>` - set or replace a description.
   - `ls`.
   This CLI is the fallback; the usual path is `add_repo` from the relay (below).
4. **State** `workers.json` - `{ "<worker>": { "repo", "blockId", "instruction", "startedAt", "model"?, "effort"?, "remote"? } }`, and `panes.json` - `{ "<pane>": { "blockId", "cwd", "repo"?, "command"? } }`, both owned by the MCP server. No Rex session is stored; it is looked up on every scan. Old entries with a `session` field still load.
5. **Relay agent** `~/.claude/agents/relay.md` - `tools: mcp__relay__*, SendMessage, ListAgents`. Prompt rules below.
6. **Launcher** `bin/relay` - runs, from a Rex tab: `claude --agent relay --name me --mcp-config ~/.claude/relay/mcp.json --strict-mcp-config --disallowedTools "Bash Edit Write Read Glob Grep WebFetch WebSearch Skill Agent mcp__*" ...` with the relay tools re-allowed, as a second layer in case `tools:` does not fully restrict a main `--agent` session (undocumented). Exact flag mix verified during build.
7. **Rex CLI path** - server calls `/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex` (configurable), so PATH does not matter.

## Tool behavior

- `repos()` - list registry with descriptions.
- `add_repo(path, name?, desc?)` - same rules as `relay-repos add`. Before writing, I am asked to confirm with a question (see Questions) showing the resolved path, name and description. Only my answer registers; Cancel or no answer registers nothing.
- `set_repo_desc(repo, desc)` - same rules as `relay-repos desc`; an empty `desc` clears it. Refuses an unregistered repo. Before writing, I am asked to confirm with a question showing the name and the old and new description. Cancel or no answer changes nothing. Commands, model and effort are kept.
- `start(repo, instruction)` - refuse unknown repo. Worker name = repo name, else `<repo>-2`, `-3`... (first free among live workers). Open a tab in the repo's Rex session (see Rex sessions), label = worker name, cwd = repo path, command: `claude --name <worker> [--remote-control <worker>] --plugin-dir mods/worker --settings <env> --append-system-prompt <report-back rule> -- <instruction>`. Instruction is passed as one argv element after `--`, so it is verbatim and cannot be read as a flag. Report-back rule: replies are forwarded automatically, so never send them to `me` with SendMessage. The rule also says the relay only forwards messages and has no tools or workers, so the worker does all the work itself, including git when asked. Returns the worker name, its tab and Rex session.
- `sessions()` - live workers from `workers.json` with each one's starting instruction and up to 5 recent task titles from its reports (used for routing), joined by name with `claude agents --json` (`status`, `state`, `waitingFor`). Each worker also gets the last 40 lines of its screen, captured on every call, so one call answers a status question without relying on chat history. Drops entries whose pane is in no Rex session. Shows "waiting for permission - open tab <name>" when relevant.
- `logs(worker, lines=100)` - `rex capture --trim` of the worker's tab, last N lines. Refuses names not in `workers.json`.
- `stop(worker)` - `rex block close -s <session> <block_id>`, with the session the pane is in now. Refuses names not in `workers.json`. The conversation is kept by Claude Code.
- Workers are tracked by Rex pane (block), not tab, so layout changes never lose them. `stop` closes only the worker's pane.
- Layout tools (change only what is shown): `focus(worker)`, `place(worker, next_to, side?, ratio?)` with `next_to` a worker or `me`, `own_tab(worker)`, `zoom(worker|me, on?)`, `swap(a, b)`, `show_all()` (two-column grid in the oldest worker's tab, gathering workers from every session), `open_pane(repo?, next_to?, side?, ratio?, command?, save_as?)`: a terminal in a registered repo's folder, as a new tab in the repo's session, or beside a pane in that pane's session (whatever its repo). `me` needs the relay to run inside Rex.
- Rex sessions: one per repo. It is the first session whose label equals the repo's registry name. If there is none, `start` or `open_pane` creates it with the worker or pane as its first tab (`rex new <repo> --window <tab>`), so no empty shell tab is left. Panes may be moved to any session; each call scans all of them (`rex ls`, then `rex block ls` per session) and forgets only panes found in none. Rex keeps a session after its last pane closes, so the relay ends one that is named after a registered repo and has no panes left: after `stop`, `close_pane`, `place`, `own_tab` and `show_all`, and on the next call that scans Rex for panes closed any other way. It checks again right before ending it. Sessions with any pane, or not named after a repo, are only ended through `close_session`.
- Moving across sessions: `rex move` and `rex swap` work within one session only. The relay gives the pane its own tab, transfers that tab with `rex window move <window> -s <from> --to <to>` (processes keep running), then moves it beside the target. `place` leaves the moved pane in the target's session. `swap` uses a temporary holder pane to remember the first pane's position.
- Home session: the repo's session, for workers and opened panes with a repo. `own_tab` puts such a pane in its own tab there, recreating the session if needed and closing its initial shell tab. Other panes get their own tab where they are.
- Commands: each repo can have saved commands (`relay-repos cmd add <name> <command>`, stored in `repos.json`, outside the repos so workers can't add them). `open_pane` runs a saved command directly. Any other command text asks the user (Run once / Run and save as <name> / Cancel); nothing runs without a human answer. Commands must be one line with no hidden characters. They run as `$SHELL -ic 'eval "$1"; exec "$0" -il'`, so they see the user's normal shell setup and leave a shell open when they end.
- Any pane: layout tools, `logs` and `focus` take any pane in the relay's session or in a session labeled with a registered repo name, not just workers. Names: workers, `me`, panes the relay opened (unique names like `shell`, `shell-2`, `dev`, tracked in `panes.json`), and the user's own panes by Rex label. A label that is shared, empty, contains hidden characters or matches a relay name gets a short id (`shell@1a2b3c`). `panes` lists them all by session and tab with program and folder.
- `close_pane(pane)`: an idle shell the relay opened closes at once; any other non-worker pane needs a Close / Cancel question showing pane, folder and program. Refuses `me` and workers (`stop` ends workers).
- `close_session(session?)`: closes a Rex session by name; with no name, every empty one named after a registered repo. An empty session closes at once; one with panes needs a Close / Cancel question listing each pane's program and folder. Refuses the relay's own session, sessions with workers (`stop` them first) and a name several sessions share.
- `run(pane, command)` types one command into an open terminal at its shell prompt and returns the output; `interrupt(pane)` presses Ctrl+C once there. Both always ask me, even for saved commands and with `confirm: never`, and both refuse `me`, workers and any pane running Claude. `run` clears a half-typed line with Ctrl+C first, waits up to 10 seconds, then returns at most the last 100 lines and whether the prompt is back or it is still running. `interrupt` waits up to 5 seconds. A command is one line of at most 300 characters. There is no exit status, output is not checked for secrets, and it cannot type into running programs (ssh, REPLs, y/n prompts). A pane is at its prompt only when an interactive shell is alone in the foreground and reads keys raw (Rex `input_mode`, plus `ps` for the process group and the shell's arguments). Tested with zsh and bash; fish untested. The `run` question names the shell and its pid, so an answer only counts for that terminal. Commands with history expansion (`!!`, leading `^`) are refused, and only lines new since the command are returned.
- Worker defaults: `relay-repos defaults [--repo R] [--model M] [--effort E] [--remote on|off] [--suggest auto|ask|off] [--clear]`. `suggest` (relay-wide only, off when unset) lets the relay pick a new worker's model/effort from the task: `auto` passes it to `start`, `ask` asks in chat first. The `repos` tool reports the mode and each repo's own model/effort; the tiers are rules in `agents/relay.md`. A start uses the model/effort named in the request, else the repo's default (in `repos.json`), else the relay-wide default (`defaults.json`), else Claude Code's own default. So `/model` in the relay no longer changes workers once a default is set. Remote Control follows the same order and is on when nothing sets it.
- Reporting back: two mods (function hook plugins) in `mods/`, loaded with `--plugin-dir`. No model rewrites a worker's words.
  - `mods/worker` (every worker; learns the relay and its own name from `RELAY_NAME` and `RELAY_WORKER` in `--settings`): when a main-loop turn ends it sends every text block of the turn to the relay with `$.session.send`, under the header `# [<worker>] <task>`. Interrupted, failed, refused and empty turns send a notice. A wait on the user (permission prompt, question, plan) sends a notice with what is asked. The model's own SendMessage to the relay is refused, so nothing arrives twice.
  - Task title: at most 9 words. A small `$.model.complete` call (haiku) gets the previous title and the new messages and answers keep or a new title. It is stored per session in `$.store`; if the call fails the previous title stays.
  - `mods/relay` (the relay; loaded by `bin/relay`). Each worker stores its reports as files in `~/.claude/relay-reports/me/<worker>/`, labelled needs-you, waiting, failed or done (waits and failures by rule, finished replies by one Haiku call, which also marks the questions the user's messages answered). The `reports` pane shows one row per worker, each worker's replies with a reply field, and a catch-up the relay compiles on request through the `open_reports`, `show_catch_up` and `clear_reports` tools. Setting "Worker reports" in `/config`: `reply` (default) makes each report the relay's own reply without a model call; `panel` keeps reports out of the chat; `row` draws the report where it arrives; `retype` asks the model to repeat it. Stopping a worker deletes its folder, after a question if anything is unaddressed. Answered or read reports are deleted after 7 days.
  - Messages from the user in the relay chat still go to workers with SendMessage.
  - Setting "Confirm worker actions": `always` (default) applies the two checks below; `never` turns both off, hidden-character refusal included.
  - In every display mode, `mods/relay` asks before every `start`, showing the repo, the instruction and any named model, effort or Remote Control choice, unmodified. If any of them has a hidden character (control, format or default-ignorable characters other than tab and newline, or line/paragraph separators), the start is refused without asking. Only Start runs it; Cancel, a dismissed question or a failed question refuses it. This guard covers only `start`.
  - In every display mode, `mods/relay` also asks before a SendMessage with a message that is not one of the last 5 prompts I typed (trimmed, optionally minus a leading `<to>:`, `<to>,` or `@<to>`), and each typed prompt allows a single send; hidden characters in the recipient always refuse it, those in a message that needs asking refuse it without asking, and only Send runs it.
- Questions: when a server tool (`add_repo`, `set_repo_desc`, `logs`, `open_pane`, `close_pane`, `close_session`, `run`, `interrupt`, `stop`) needs my answer, it does nothing and returns a `[relay question <id>]` marker. `mods/relay` reads it with `pending_question`, asks with `$.ui.ask` and sends the answer with `answer_question`, which runs the call again unless the answer is Cancel; a question whose content has changed is asked again. MCP elicitation is not used because its dialogs only appear in the terminal and time out after 60s, while question dialogs also reach Remote Control. The two answer tools are hidden from the model (`_meta.ui.visibility: ["app"]`), so it cannot answer for me. They must still be in the `tools` list of `agents/relay.md`, or the mod cannot call them either (tested 2026-12-23 on 2.1.357). "Confirm worker actions: never" does not skip these.
- Only `run` and `interrupt` send keys or text to a terminal (`rex send`, `rex send-key`), only after my answer to their question, and never to `me`, a worker or a pane running Claude.

## Attachments

- `start` and `SendMessage` carry text only, so images and PDFs travel as file paths.
- `mods/relay` saves each attachment of a typed prompt to `~/.claude/relay-attachments/` and lists the paths in the relay model's context. Workers launch with `--add-dir` for that folder.
- The relay prompt adds one `Attached file: <path>` line per file to what it forwards. This relies on the model; nothing enforces it.
- The `SendMessage` confirm ignores trailing lines that name a file in that folder with a generated name, so forwarding attachments does not ask. The model could name an earlier saved file without a confirm.
- Files older than 7 days are deleted at relay start and after each save, with age taken from the timestamp in the name. Items that cannot be saved are reported to the user.
- A worker's `share_file` checks the file's type by extension and content, refuses links, secret-looking names, text that looks like it holds secrets and zips with secret-looking entries, asks for every zip and for paths outside the project, its git worktrees and temp folders, copies the file to the attachments folder and adds an `Attached file:` line to the report.
- The report JSON records each shared file's path, size and mtime in `files`. `mods/relay` lists and sends only files in that record that are unchanged, never paths that only appear in report text.
- When a report has shared files, `mods/relay` asks the relay model to call `SendUserFile`, and denies that tool for any other path. This does not depend on where the last prompt came from: a restart loses that, and the user may have moved to their phone since.
- A mod's own `$.tool.call` uploads the file but the phone shows nothing (tested 2026-12-23 on 2.1.357), so the model has to make the call.
- `shared_files` lists files from every stored report, finished ones included, so the relay can resend one after a restart.

## Relay prompt rules

- Never read or change code. Run commands only through `open_pane`, `run` and `interrupt`, when I ask. Use only the relay tools, SendMessage, ListAgents.
- Pick the repo from my words and the repo descriptions. If two repos could match, ask.
- Routing: my explicit choice wins (a named worker, or "new", "separately", "in parallel"). No worker in that repo -> start one. Otherwise call `sessions` and compare: related to a worker's current or recent task -> send to it, unrelated -> start a new worker, both without asking. Follow-ups and answers go to the worker they are about. Ask only when several match equally; when unsure whether it is related, start a new one.
- Say where each message went in one line, e.g. `-> latex-editor`.
- Stop workers only when I ask. Register a repo only when I ask, and only through `add_repo`. Change a repo's description only when I ask, and only through `set_repo_desc`.
- Forward my messages to workers verbatim with SendMessage.
- Never repeat worker reports; `mods/relay` shows them. Add only a question I need to answer.
- Never approve anything; when a worker waits on a prompt, tell me which tab.
- Status questions: call `sessions` every time and answer from the live screens, never from earlier reports or checks. Background from a report is labelled as such.

## Known limits (accepted)

- The relay can still SendMessage any session on the machine, not only workers.
- Workers run in the repo checkout directly (no worktrees), so two workers in the same repo can collide. My call: allowed, warned in `start` output.
- Workers load my global CLAUDE.md and plugins like any session.
- A never-trusted repo shows the trust dialog in the worker tab; I answer it there, then the instruction runs.
- Closing a Rex tab kills the worker process; unsaved in-flight tool calls are lost.

## Calls settled after review (mine, check them)

- **Mods need the relay and worker restarted.** Sessions started before a change to `bin/relay` or `src/` keep the old behaviour.
- **Spike first.** Before building the server, prove the reply path by hand: two interactive sessions in Rex tabs, worker named by `--name`, worker SendMessages `me`, relay shows it both idle and mid-turn. If it fails, fallback is polling `logs`, and the design is revisited before building.
- **Names.** Launcher refuses to start if a live session named `me` already exists (`claude agents --json`), so there is one relay at a time. `start` skips any worker name already used by a live session on the machine, not only live relay workers. `sessions()` joins on name, which is then unique among live sessions. Resume ambiguity by name is accepted; `claude --resume` shows a picker.
- **Relay restart.** Workers survive the relay. On startup the server reconciles `workers.json` against live Rex tabs: entries with a live tab are adopted, the rest dropped. Workers address `me` by name, so a restarted relay receives their replies. A worker resumed by hand with `claude --resume` has no mod and reports nothing. Closing the relay never closes workers.
- **Relay resume.** The mod saves the session id and start folder to `relay-reports/me/session.json` on each typed prompt. It does not save at session start, so an unused relay does not replace the last one, and it follows `/clear`. `relay resume` launches with the usual flags plus `--resume <id>`. `--continue` is not used because it could pick another conversation in the same folder.
- **Outside Rex.** If the relay is started outside Rex (no `REX_BLOCK`), workers still open in their repo's session. There is no relay session then, so `me` is unavailable.
- **Workers start with `--no-chrome`.** Otherwise a Chrome consent dialog blocks each new worker (seen in the spike).
- **Relay folder.** The launcher runs the relay from `~/.claude/relay` (override with `RELAY_CWD`), so its trust prompt is answered once and no project CLAUDE.md loads into it.
- **Tool limits.** Verified in e2e: `tools:` in the agent plus `--strict-mcp-config` leaves the relay with only its eight tools; no extra `--tools`/`--disallowedTools` flags needed.
- **Version.** Installed Claude Code is now 2.1.346; flags are verified on the installed version.

## Left to the builder

- Exact disallow/allow flag combination for the launcher, verified by test.
- How the server waits for/validates the Rex tab after creation.
- Tests below.

## Tests

1. Relay cannot run Bash, Read, Edit, Skill or unrelated MCP tools (ask it to, confirm refusal by tooling, not just by prompt).
2. `start` with an unregistered repo is refused.
3. Instruction containing apostrophes, quotes, `$(...)`, newlines, and a leading `--` arrives verbatim.
4. Full round trip: start -> worker opens tab -> worker replies to `me` -> relay shows reply -> I send a follow-up -> worker answers -> stop closes tab.
5. Second worker on the same repo gets `<repo>-2`.
6. A worker waiting on a permission prompt shows as waiting in `sessions`, and the relay does not answer it.
7. `logs`/`stop` refuse names that are not relay workers.
8. `add_repo` registers only after I confirm in the question; Cancel registers nothing.
9. Routing: with one live worker in a repo, a related message goes to that worker and an unrelated task starts a new one, both without a question. Naming a worker or saying "new" overrides this.
