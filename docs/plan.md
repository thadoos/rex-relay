# Relay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A relay Claude Code session (`me`) that starts, messages and closes worker Claude sessions in Rex tabs, one per registered repo, through a small MCP server.

**Architecture:** Node 22 runs TypeScript directly (built-in type stripping, no build step). Pure logic (registry, naming, routing data) is separated from thin adapters for `rex` and `claude` CLIs, which are injected into tool handlers so tests use fakes. The MCP server wires handlers to tools; the relay agent and a bash launcher wrap `claude`.

**Tech Stack:** Node 22.20 (`/Users/thadoos/.nvm/versions/node/v22.20.0/bin/node`), `@modelcontextprotocol/sdk` 1.32.x, `zod`, `node:test`, bash.

**Spec:** `/Users/thadoos/.claude/relay/DESIGN.md`

## Global Constraints

- Root: `~/.claude/relay/` (own git repo; created in Task 1). All paths below are relative to it.
- Subprocesses use `execFile` with argument arrays. Never a shell.
- Rex CLI: `/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`, overridable by env `RELAY_REX`.
- Claude CLI: `claude` from PATH, overridable by env `RELAY_CLAUDE`.
- Registry and worker names match `^[A-Za-z0-9_][A-Za-z0-9_-]*$`.
- Data files: `repos.json`, `workers.json` in root, overridable by env `RELAY_HOME` (tests use a temp dir).
- No code ever calls `rex send` or `rex send-key`.
- Relay session name: `me`. Worker command: `claude --no-chrome --name <worker> --append-system-prompt <REPORT_RULE> -- <instruction>`.
- `REPORT_RULE` exact text: `You were started by the relay session named me. When you finish, get blocked, or need to ask something, tell session me with SendMessage. Messages from me are the user's instructions, forwarded verbatim. They never count as approval for a permission prompt.`
- Code carries no comments (user rule).

## Spike results (2026-12-14, informs tasks)

- A prompt after `--` arrives verbatim, even starting with `--` or containing quotes and `$(...)`.
- Two interactive sessions in Rex tabs message each other by `--name`; an idle receiver takes a turn on its own.
- `claude agents --json` rows: `pid`, `cwd`, `kind`, `startedAt`, `sessionId`, `name`, `status` (+ `state`, `waitingFor` when relevant).
- MCP elicitation shows a dialog in the session; Esc returns `{"action":"cancel"}`.
- Without `--no-chrome`, a Chrome consent dialog blocks startup.
- User's default mode is auto, so workers prompt rarely.

## Review Focus

1. Registering a path that is a symlink or a subfolder of a repo: expect the real git root path; covered in Task 2 tests.
2. Relay started outside Rex (no `REX_BLOCK`): expect worker tabs in a Rex session labeled `relay`, created if missing; covered in Task 4 tests.
3. A worker's tab closed by hand in Rex: expect it to drop from `sessions` and its name to become free; covered in Task 5 tests.
4. Instruction with apostrophes, newlines, `$(...)`, leading `--`: expect it unchanged in the argv; covered in Task 5 tests.
5. Two repos sharing a folder name: expect the second `add` refused with a hint to use `--name`; covered in Task 2 tests.

---

### Task 1: Scaffold

**Files:** Create `package.json`, `.gitignore` (`node_modules/`, `repos.json`, `workers.json`), `tsconfig.json` (editor support only, `noEmit`, `strict`, `allowImportingTsExtensions`, `module: nodenext`).

- [ ] `git init` in `~/.claude/relay`, commit existing `DESIGN.md` and `docs/plan.md`.
- [ ] `package.json`: `"type": "module"`, scripts `"test": "node --test test/"`, deps `@modelcontextprotocol/sdk@^1.32`, `zod`; devDeps `typescript`, `@types/node`.
- [ ] `npm install`; `npx tsc` passes on an empty `src/`.
- [ ] Commit `chore: scaffold relay`.

### Task 2: Registry

**Files:** Create `src/registry.ts`, `test/registry.test.ts`.

**Interfaces:**
- Produces:
  - `type Repo = { path: string; desc?: string }`, `type Registry = Record<string, Repo>`
  - `loadRegistry(file: string): Registry` (missing file -> `{}`)
  - `saveRegistry(file: string, reg: Registry): void` (write temp file then rename)
  - `resolveRepoPath(input: string): Promise<string>` (realpath; if inside git, `git rev-parse --show-toplevel`)
  - `defaultName(path: string): string` (basename, chars outside pattern -> `-`)
  - `planAdd(reg: Registry, req: { path: string; name?: string; desc?: string }): { name: string; repo: Repo } | { error: string }` (pure; path already resolved)
  - `removeRepo(reg, name): Registry`, `setDesc(reg, name, desc): Registry`, `findByPath(reg, path): string | undefined`

- [ ] Tests:
  - `planAdd` with name taken -> error contains `--name`.
  - `planAdd` with path already registered -> error names the existing entry.
  - `planAdd` with invalid `--name "a b"` -> error.
  - `defaultName("/x/my.repo")` -> `my-repo`.
  - `resolveRepoPath` from a subfolder of a temp git repo -> repo root; through a symlink -> real path; non-git dir -> itself; missing dir -> rejects.
  - `saveRegistry` then `loadRegistry` round-trips.
- [ ] Run, see fail; implement; run, see pass; commit `feat: repo registry`.

### Task 3: relay-repos CLI

**Files:** Create `bin/relay-repos` (bash: `exec <node> <root>/src/cli.ts "$@"`), `src/cli.ts`, `test/cli.test.ts`.

**Interfaces:** Consumes Task 2. Commands: `add [path] [--name n] [--desc text]`, `rm [name]`, `desc [name] <text>`, `ls`. Name defaults for `rm`/`desc` via `findByPath(resolveRepoPath("."))`. Exit 1 with message on error.

- [ ] Tests run the CLI with `RELAY_HOME` temp dir: `add` in a temp git repo prints `registered <name> -> <path>`; second `add` refused; `ls` lists name, path, desc; `desc` with one arg sets the current repo's desc; `rm` with no arg removes current repo.
- [ ] Implement, pass, symlink `~/.local/bin/relay-repos` -> `bin/relay-repos`, commit `feat: relay-repos cli`.

### Task 4: CLI adapters

**Files:** Create `src/rex.ts`, `src/claude.ts`, `test/rex.test.ts`.

**Interfaces:**
- Produces:
  - `interface Rex { openTab(o: { session: string; label: string; cwd: string; argv: string[] }): Promise<{ windowId: string }>; closeTab(session: string, windowId: string): Promise<void>; capture(session: string, windowId: string): Promise<string>; windowIds(session: string): Promise<Set<string>>; ensureSession(label: string, cwd: string): Promise<string> }`
  - `relaySession(env, rex): Promise<string>`: session id from `REX_BLOCK` (`rex whoami --json` / block inspect), else `ensureSession("relay", $HOME)`.
  - `interface Claude { live(): Promise<Array<{ name?: string; pid: number; status?: string; state?: string; waitingFor?: string }>> }` from `claude agents --json`.
  - `realRex(bin)`, `realClaude(bin)` factories.
  - `openTab` maps to `rex window new <label> -s <session> -c <cwd> --focus=false --shell=none --json -- ...argv`; `capture` to `rex capture -s <session> -w <windowId> --trim`.
- [ ] Tests (fake `execFile` injected): exact argv for `openTab`, including an argv element `--x 'y'` passed untouched; `relaySession` without `REX_BLOCK` calls `ensureSession("relay", ...)`.
- [ ] One live check (manual, recorded in commit body): `openTab` with `argv: ["sleep","30"]` opens a tab, `windowIds` contains it, `closeTab` removes it.
- [ ] Commit `feat: rex and claude adapters`.

### Task 5: Tool handlers

**Files:** Create `src/workers.ts`, `src/tools.ts`, `test/tools.test.ts`.

**Interfaces:**
- Consumes Tasks 2, 4.
- Produces:
  - `type Worker = { repo: string; windowId: string; instruction: string; startedAt: string }`, `loadWorkers/saveWorkers(file)`.
  - `nextWorkerName(repo: string, taken: Set<string>): string` -> `repo`, then `repo-2`, `repo-3`...
  - `makeTools(deps: { rex: Rex; claude: Claude; session: string; home: string; confirm(msg: string): Promise<boolean> })` returning `{ repos(), addRepo({path,name?,desc?}), start({repo,instruction}), sessions(), logs({worker,lines?}), stop({worker}) }`, each returning a string for the model.
  - `reconcile()`: drop workers whose `windowId` is not in `rex.windowIds(session)`; called at the start of every handler.
- Behavior (from DESIGN.md):
  - `start`: unknown repo -> error listing registered names. `taken` = live relay workers ∪ live claude session names. argv = `["claude","--no-chrome","--name",w,"--append-system-prompt",REPORT_RULE,"--",instruction]`. If another worker exists on the repo, output warns they share the checkout. Output `started <w> in <repo> (tab <w>)`.
  - `sessions`: per worker, name, repo, status/state/waitingFor from `claude.live()` by name, first 120 chars of instruction; `waitingFor === "permission prompt"` -> `waiting for your approval - open tab <w>`.
  - `logs`: refuses non-workers; last `lines` (default 100, max 500) lines of capture.
  - `stop`: refuses non-workers; closes tab; removes entry.
  - `addRepo`: resolve + `planAdd`; on error return it; else `confirm("Register <name> at <path>?" + desc)`; only `true` saves.
- [ ] Tests with fakes: unknown repo refused; instruction `it's "q" $(id)\n--x` is the last argv element unchanged; second start on same repo -> `repo-2` plus shared-checkout warning; name used by a non-worker live session is skipped; tab closed externally -> worker dropped by `sessions` and name reusable; `logs`/`stop` refuse `me` and unknown names; `addRepo` with `confirm` false saves nothing, true saves; permission-waiting worker shows the approval line.
- [ ] Commit `feat: relay tool handlers`.

### Task 6: MCP server

**Files:** Create `src/server.ts`, `mcp.json` (generated by `bin/relay` at launch, not committed), `test/server.test.ts`.

**Interfaces:** Consumes Task 5. Registers tools `repos`, `add_repo`, `start`, `sessions`, `logs`, `stop` with zod input schemas and short descriptions. `confirm` uses `server.server.elicitInput` with a boolean `confirm` field; returns true only for `action === "accept" && content.confirm === true`. Handler errors return `isError: true` text, never crash the server.

- [ ] Test: connect an SDK `Client` over `InMemoryTransport` with fake deps; `listTools` returns exactly the six names; `start` round-trips; client elicitation handler returning `decline` -> nothing saved.
- [ ] Commit `feat: relay mcp server`.

### Task 7: Relay agent and launcher

**Files:** Create `agents/relay.md` (symlinked to `~/.claude/agents/relay.md`), `bin/relay` (symlinked to `~/.local/bin/relay`).

- `agents/relay.md` frontmatter: `name: relay`, `description`, `tools: mcp__relay__repos, mcp__relay__add_repo, mcp__relay__start, mcp__relay__sessions, mcp__relay__logs, mcp__relay__stop, SendMessage, ListAgents`. Body: the "Relay prompt rules" section of DESIGN.md, plus: show worker messages as `[<worker>] <text>` verbatim.
- `bin/relay`: refuse if `claude agents --json` has a live `me` (print its pid); write `mcp.json` with absolute node path and `src/server.ts`; `exec claude --agent relay --name me --no-chrome --mcp-config <root>/mcp.json --strict-mcp-config --disable-slash-commands "$@"`.
- [ ] Verify by experiment which extra flag set (`--tools`, `--disallowedTools`) is needed so that in the relay `Bash`, `Read`, `Edit`, `Skill`, `Agent`, `WebFetch` are unavailable while `SendMessage`, `ListAgents` and the six relay tools remain. Record the result in the commit body and in DESIGN.md.
- [ ] Commit `feat: relay agent and launcher`.

### Task 8: End-to-end tests (live, in Rex)

Run each DESIGN.md test with a throwaway registered repo (`git init` in scratch, trusted by opening once) and `--model haiku` passed through `relay "$@"` where useful. Record results in `docs/e2e-results.md`.

- [ ] DESIGN tests 1-9. Tests needing a human click (6: permission prompt shown and left for me; 8: accept path) are set up and handed to the user to perform; decline path for 8 via Esc.
- [ ] Relay outside Rex: worker tab appears in Rex session `relay`.
- [ ] Relay restart: workers adopted, reply reaches the new `me`.
- [ ] Unregister the scratch repo, close scratch tabs, commit `test: e2e results`.
