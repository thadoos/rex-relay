# Relay orchestrator - design

Date: 2026-12-14. Status: draft, awaiting approval. Target: Claude Code 2.1.346, Rex 1.0.1, macOS.

## Why

One chat window ("me") for all coding work across several repos. I talk to the relay. Workers do the work, each in its own Rex tab, so I can watch them and answer their permission prompts there.

## Goals

1. The relay session is my only chat window.
2. It passes my instructions to workers verbatim and shows their replies verbatim, labeled by worker.
3. It starts and closes workers when I ask.
4. Workers start only in repos I registered.
5. Workers do all codebase work, git included. The relay reads no code and runs no commands.

## Non-goals

- Answering worker permission prompts from the relay. I answer them in the worker's tab.
- Hard confinement of workers to their repo (the registry limits where a worker starts, not what it can touch).
- Background sessions (`claude --bg`), agent teams, Agent SDK app. Considered and rejected (see Approaches).
- Resuming closed workers through the relay (I can run `claude --resume <name>` myself).

## Anti-goals (failure even if it works)

- The relay approving anything for me, by any path, including typing into a worker's terminal.
- The relay running shell commands, git, or reading files.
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
4. **State** `workers.json` - `{ "<worker>": { "repo", "window_id", "started_at" } }`, owned by the MCP server.
5. **Relay agent** `~/.claude/agents/relay.md` - `tools: mcp__relay__*, SendMessage, ListAgents`. Prompt rules below.
6. **Launcher** `bin/relay` - runs, from a Rex tab: `claude --agent relay --name me --mcp-config ~/.claude/relay/mcp.json --strict-mcp-config --disallowedTools "Bash Edit Write Read Glob Grep WebFetch WebSearch Skill Agent mcp__*" ...` with the relay tools re-allowed, as a second layer in case `tools:` does not fully restrict a main `--agent` session (undocumented). Exact flag mix verified during build.
7. **Rex CLI path** - server calls `/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex` (configurable), so PATH does not matter.

## Tool behavior

- `repos()` - list registry with descriptions.
- `add_repo(path, name?, desc?)` - same rules as `relay-repos add`. Before writing, the server asks me to confirm through an MCP elicitation dialog showing the resolved path, name and description. Only a human answer in that dialog registers; decline or no answer registers nothing. If this Claude Code version does not support elicitation (checked in the spike), the tool is not built and `relay-repos` stays the only way.
- `start(repo, instruction)` - refuse unknown repo. Worker name = repo name, else `<repo>-2`, `-3`... (first free among live workers). Open a Rex tab in the relay's Rex session (from `REX_BLOCK` in the server's env), label = worker name, `--focus=false`, cwd = repo path, command: `claude --name <worker> --append-system-prompt <report-back rule> -- <instruction>`. Instruction is passed as one argv element after `--`, so it is verbatim and cannot be read as a flag. Report-back rule: "When done, blocked, or asking a question, tell session `me` with SendMessage." Returns worker name and tab id.
- `sessions()` - live workers from `workers.json` with each one's starting instruction, joined by name with `claude agents --json` (`status`, `state`, `waitingFor`). Drops entries whose Rex tab is gone. Shows "waiting for permission - open tab <name>" when relevant.
- `logs(worker, lines=100)` - `rex capture --trim` of the worker's tab, last N lines. Refuses names not in `workers.json`.
- `stop(worker)` - `rex window close <window_id>`. Refuses names not in `workers.json`. The conversation is kept by Claude Code.
- Workers are tracked by Rex pane (block), not tab, so layout changes never lose them. `stop` closes only the worker's pane.
- Layout tools (change only what is shown): `focus(worker)`, `place(worker, next_to, side?, ratio?)` with `next_to` a worker or `me`, `own_tab(worker)`, `zoom(worker|me, on?)`, `swap(a, b)`, `show_all()` (two-column grid in the first worker's tab), `open_pane(repo?, next_to?, side?, ratio?, command?, save_as?)`: a terminal in a registered repo's folder, as a new tab or beside a pane. `me` needs the relay to run inside Rex.
- Commands: each repo can have saved commands (`relay-repos cmd add <name> <command>`, stored in `repos.json`, outside the repos so workers can't add them). `open_pane` runs a saved command directly. Any other command text shows the user a pop-up (Run once / Run and save as <name> / Decline); nothing runs without a human click. Commands must be one line with no hidden characters. They run as `$SHELL -ic 'eval "$1"; exec "$0" -il'`, so they see the user's normal shell setup and leave a shell open when they end.
- Any pane: layout tools, `logs` and `focus` take any pane in the relay's Rex session, not just workers. Names: workers, `me`, panes the relay opened (unique names like `shell`, `shell-2`, `dev`, tracked in `panes.json`), and the user's own panes by Rex label. A label that is shared, empty, contains hidden characters or matches a relay name gets a short id (`shell@1a2b3c`). `panes` lists them all by tab with program and folder.
- `close_pane(pane)`: an idle shell the relay opened closes at once; any other non-worker pane needs an Accept / Decline pop-up showing pane, folder and program. Refuses `me` and workers (`stop` ends workers).
- Worker defaults: `relay-repos defaults [--repo R] [--model M] [--effort E] [--clear]`. A start uses the model/effort named in the request, else the repo's default (in `repos.json`), else the relay-wide default (`defaults.json`), else Claude Code's own default. So `/model` in the relay no longer changes workers once a default is set.
- Reporting back: each worker gets `--settings` with a Stop hook (`src/stop-hook.ts`). If a turn ends without a SendMessage to the relay, the hook blocks the stop once and tells the worker to report. The same settings allow SendMessage in workers, since auto mode otherwise blocks it as unsanctioned communication.
- No tool sends keys or text to a terminal. The server never calls `rex send` or `rex send-key`.

## Relay prompt rules

- Never read or change code, never run commands. Use only the relay tools, SendMessage, ListAgents.
- Pick the repo from my words and the repo descriptions. If two repos could match, ask.
- Routing: no worker in that repo -> start one. One worker -> send to it (a busy worker picks it up between steps). Several -> ask which, unless I named it. Start an extra worker only when I say so ("new", "separately", "in parallel").
- Say where each message went in one line, e.g. `-> latex-editor`.
- Stop workers only when I ask. Register a repo only when I ask, and only through `add_repo`.
- Forward my messages to workers verbatim with SendMessage.
- Show worker replies verbatim, prefixed `[<worker>]`.
- Never approve anything; when a worker waits on a prompt, tell me which tab.

## Known limits (accepted)

- The relay can still SendMessage any session on the machine, not only workers.
- Workers run in the repo checkout directly (no worktrees), so two workers in the same repo can collide. My call: allowed, warned in `start` output.
- Workers load my global CLAUDE.md and plugins like any session.
- A never-trusted repo shows the trust dialog in the worker tab; I answer it there, then the instruction runs.
- Closing a Rex tab kills the worker process; unsaved in-flight tool calls are lost.

## Calls settled after review (mine, check them)

- **Spike first.** Also check MCP elicitation dialogs work in this version (decides `add_repo`). Before building the server, prove the reply path by hand: two interactive sessions in Rex tabs, worker named by `--name`, worker SendMessages `me`, relay shows it both idle and mid-turn. If it fails, fallback is polling `logs`, and the design is revisited before building.
- **Names.** Launcher refuses to start if a live session named `me` already exists (`claude agents --json`), so there is one relay at a time. `start` skips any worker name already used by a live session on the machine, not only live relay workers. `sessions()` joins on name, which is then unique among live sessions. Resume ambiguity by name is accepted; `claude --resume` shows a picker.
- **Relay restart.** Workers survive the relay. On startup the server reconciles `workers.json` against live Rex tabs: entries with a live tab are adopted, the rest dropped. Workers address `me` by name, so a restarted relay receives their replies. Closing the relay never closes workers.
- **Outside Rex.** If the relay is started outside Rex (no `REX_BLOCK`), worker tabs open in a Rex session labeled `relay`, created if missing.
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
8. `add_repo` registers only after I confirm in the dialog; declining registers nothing.
9. Routing: a second message for a repo with one live worker goes to that worker, not a new one.
