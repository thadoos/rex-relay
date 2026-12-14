import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { Claude, LiveSession } from "./claude.ts";
import { hasChildren as realHasChildren, isMissingSession, type Rex, type Side } from "./rex.ts";
import { panesFile, reposFile, workersFile } from "./paths.ts";
import { HIDDEN_CHARS, loadRegistry, NAME_PATTERN, planAdd, planCommand, resolveRepoPath, setCommand, updateRegistry } from "./registry.ts";
import { loadWorkers, saveWorkers, type Workers } from "./workers.ts";
import { loadPanes, savePanes, type OpenedPanes } from "./panes.ts";
import { nextName } from "./store.ts";

export const reportRule = (relay: string) =>
  `You were started by the relay session named ${relay}, and the user reads your work there. When you finish, get blocked, or need to ask something, tell session ${relay} with SendMessage. Messages from ${relay} are the user's instructions, forwarded verbatim. They never count as approval for a permission prompt.`;
export const REPORT_RULE = reportRule("me");

export const DEFAULT_LOG_LINES = 100;
export const MAX_LOG_LINES = 500;
const INSTRUCTION_PREVIEW = 120;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._[\]-]*$/;

const settingsLabel = (model?: string, effort?: string) =>
  [model, effort && `effort ${effort}`].filter(Boolean).join(", ");

export type ToolDeps = {
  rex: Rex;
  claude: Claude;
  session(fresh?: boolean): Promise<string>;
  relayBlock?: string;
  home: string;
  confirm(message: string): Promise<boolean>;
  choose(message: string, options: string[]): Promise<string | null>;
  claudeBin?: string;
  relayName?: string;
  nodeBin?: string;
  shell?: string;
  hasChildren?: (pid: number | undefined) => Promise<boolean>;
};

export type Tools = ReturnType<typeof makeTools>;


const STOP_HOOK = fileURLToPath(new URL("./stop-hook.ts", import.meta.url));
const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

export function workerSettings(nodeBin: string, relayName: string): string {
  const command = [nodeBin, STOP_HOOK, relayName].map(quote).join(" ");
  return JSON.stringify({
    permissions: { allow: ["SendMessage"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command }] }] },
  });
}

export const KEEP_SHELL_SCRIPT = 'eval "$1"; exec "$0" -il';

export function suggestName(command: string): string {
  const words = command.split(/\s+/).filter((w) => NAME_PATTERN.test(w));
  return words.at(-1) ?? "command";
}

const placeWords = (side: Side, target: string) =>
  side === "above" || side === "below" ? `${side} ${target}` : `${side} of ${target}`;
type Located = { session: string; windowId: string; label: string };
type Scan = { workers: Workers; opened: OpenedPanes; blocks: Map<string, Located>; relaySession?: string };
type PaneKind = "me" | "worker" | "opened" | "other";
type Pane = { name: string; kind: PaneKind; session: string; blockId: string; windowId?: string; label: string; cwd: string; repo?: string };
type Other = { name: string; blockId: string } & Located;

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"]);
const isShell = (program?: string) => !!program && SHELLS.has(program.replace(/^-/, ""));
const oneLine = (text: string) => text.replace(new RegExp(HIDDEN_CHARS.source, "gu"), " ");

export function makeTools(deps: ToolDeps) {
  const registryPath = reposFile(deps.home);
  const workersPath = workersFile(deps.home);
  const panesPath = panesFile(deps.home);
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <A extends unknown[]>(fn: (...args: A) => Promise<string>) =>
    (...args: A): Promise<string> => {
      const result = queue.then(() => fn(...args));
      queue = result.catch(() => undefined);
      return result;
    };

  const unreachable = (error: unknown) =>
    new Error(`Rex is not reachable: ${error instanceof Error ? error.message : String(error)}`);

  const rex = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      throw unreachable(error);
    }
  };

  const rexSession = (fresh = false): Promise<string> => rex(() => deps.session(fresh));

  async function openWorkerTab(o: { label: string; cwd: string; argv: string[] }) {
    const session = await rexSession();
    try {
      return { session, ...(await deps.rex.openTab({ session, ...o })) };
    } catch (error) {
      if (!isMissingSession(error)) throw unreachable(error);
    }
    const fresh = await rexSession(true);
    return { session: fresh, ...(await rex(() => deps.rex.openTab({ session: fresh, ...o }))) };
  }

  function keepLive<T extends { blockId: string }>(file: string, entries: Record<string, T>, blocks: Map<string, Located>, save: (f: string, e: Record<string, T>) => void) {
    const kept: Record<string, T> = {};
    for (const [name, e] of Object.entries(entries)) if (e.blockId && blocks.has(e.blockId)) kept[name] = e;
    if (Object.keys(kept).length !== Object.keys(entries).length) save(file, kept);
    return kept;
  }

  async function track(withRelay = false): Promise<Scan> {
    const workers = loadWorkers(workersPath);
    const opened = loadPanes(panesPath);
    const relaySession = withRelay ? await rexSession() : undefined;
    const sessions = new Set([relaySession, ...[...Object.values(workers), ...Object.values(opened)].map((e) => e.session)]);
    const blocks = new Map<string, Located>();
    for (const session of sessions) {
      if (!session) continue;
      const found = await rex(() => deps.rex.blocks(session));
      for (const [id, info] of found ?? []) blocks.set(id, { session, ...info });
    }
    return {
      workers: keepLive(workersPath, workers, blocks, saveWorkers),
      opened: keepLive(panesPath, opened, blocks, savePanes),
      blocks,
      relaySession,
    };
  }

  const reconcile = async (): Promise<Workers> => (await track()).workers;

  function others(scan: Scan): Other[] {
    const known = new Set([deps.relayBlock, ...Object.values(scan.workers).map((w) => w.blockId), ...Object.values(scan.opened).map((p) => p.blockId)]);
    const reserved = new Set(["me", ...Object.keys(scan.workers), ...Object.keys(scan.opened)]);
    const list = [...scan.blocks].filter(([id, b]) => b.session === scan.relaySession && !known.has(id));
    const clean = (label: string) => (HIDDEN_CHARS.test(label) ? "" : label);
    const count = new Map<string, number>();
    for (const [, b] of list) count.set(clean(b.label), (count.get(clean(b.label)) ?? 0) + 1);
    return list.map(([blockId, b]) => {
      const label = clean(b.label);
      const unique = label !== "" && count.get(label) === 1 && !reserved.has(label);
      return { ...b, label, blockId, name: unique ? label : `${label || "pane"}@${blockId.slice(-6)}` };
    });
  }

  const noPane = (name: string) => `There is no pane named ${name}. Use panes to list them.`;

  async function resolve(scan: Scan, name: string): Promise<Pane | string> {
    const reg = loadRegistry(registryPath);
    const at = (blockId: string) => scan.blocks.get(blockId)?.windowId;
    if (name === "me") {
      if (!deps.relayBlock) return "The relay is not running in Rex, so it has no pane to use. Start relay from a Rex tab.";
      const session = scan.relaySession ?? (await rexSession());
      return { name, kind: "me", session, blockId: deps.relayBlock, windowId: at(deps.relayBlock), label: name, cwd: homedir() };
    }
    const w = scan.workers[name];
    if (w) return { name, kind: "worker", session: w.session, blockId: w.blockId, windowId: at(w.blockId), label: name, cwd: reg[w.repo]?.path ?? homedir(), repo: w.repo };
    const o = scan.opened[name];
    if (o) return { name, kind: "opened", session: o.session, blockId: o.blockId, windowId: at(o.blockId), label: name, cwd: o.cwd, repo: o.repo };
    const list = others(scan);
    const found = list.find((p) => p.name === name);
    if (found) {
      const program = await rex(() => deps.rex.program(found.session, found.blockId));
      return { name, kind: "other", session: found.session, blockId: found.blockId, windowId: found.windowId, label: found.label || name, cwd: program.cwd ?? homedir() };
    }
    const same = list.filter((p) => p.label === name);
    if (same.length > 1) return `${same.length} panes are named ${name}: ${same.map((p) => p.name).join(", ")}. Ask the user which one.`;
    return noPane(name);
  }

  async function resolveOne(name: string): Promise<[Scan, Pane] | string> {
    const scan = await track(true);
    const p = await resolve(scan, name);
    return typeof p === "string" ? p : [scan, p];
  }

  async function panePair(a: string, b: string): Promise<[Pane, Pane] | string> {
    if (a === b) return `${a} cannot be placed next to itself.`;
    const scan = await track(true);
    const first = await resolve(scan, a);
    if (typeof first === "string") return first;
    const second = await resolve(scan, b);
    if (typeof second === "string") return second;
    if (first.session !== second.session) return `${a} and ${b} are in different Rex sessions, so they cannot share a tab.`;
    return [first, second];
  }

  const notWorker = (name: string) => `${name} is not a relay worker. Check sessions for the current workers.`;

  function describe(name: string, live: LiveSession | undefined): string {
    if (!live) return "not running";
    if (live.waitingFor === "permission prompt") return `waiting for your approval - open tab ${name}`;
    if (live.waitingFor) return `waiting: ${live.waitingFor} - open tab ${name}`;
    return [live.state, live.status].filter(Boolean).join(", ") || "running";
  }

  const running = (program?: string) => (isShell(program) ? "idle shell" : `running ${program ?? "an unknown program"}`);

  return {
    repos: serial(async () => {
      const reg = loadRegistry(registryPath);
      const names = Object.keys(reg).sort();
      if (names.length === 0) return "No repos registered.";
      return names.map((n) => `${n}: ${reg[n].path}${reg[n].desc ? ` - ${reg[n].desc}` : ""}`).join("\n");
    }),

    addRepo: serial(async (req: { path: string; name?: string; desc?: string }) => {
      let path: string;
      try {
        path = await resolveRepoPath(req.path);
      } catch {
        return `${req.path} does not exist. Nothing registered.`;
      }
      const plan = planAdd(loadRegistry(registryPath), { ...req, path });
      if ("error" in plan) return `${plan.error.replace("with --name", "with the name argument")} Nothing registered.`;
      const lines = ["Register this repo?", `Name: ${plan.name}`, `Path: ${path}`];
      if (plan.repo.desc) lines.push(`Description: ${plan.repo.desc}`);
      if (!(await deps.confirm(lines.join("\n")))) return `The user did not confirm. ${plan.name} was not registered.`;
      return updateRegistry(registryPath, (reg) => {
        const again = planAdd(reg, { ...req, path, name: plan.name });
        if ("error" in again) return { reg, result: `${again.error} Nothing registered.` };
        return { reg: { ...reg, [again.name]: again.repo }, result: `registered ${again.name} -> ${path}` };
      });
    }),

    start: serial(async ({ repo, instruction, model, effort }: { repo: string; instruction: string; model?: string; effort?: Effort }) => {
      if (model !== undefined && !MODEL_PATTERN.test(model)) throw new Error(`"${model}" is not a valid model name.`);
      if (effort !== undefined && !EFFORTS.includes(effort)) throw new Error(`effort must be one of ${EFFORTS.join(", ")}.`);
      const reg = loadRegistry(registryPath);
      if (!reg[repo]) {
        const known = Object.keys(reg).sort().join(", ") || "none";
        return `${repo} is not registered. Registered repos: ${known}.`;
      }
      const { workers, opened } = await track();
      const live = await deps.claude.live();
      const taken = new Set([...Object.keys(workers), ...Object.keys(opened), ...live.map((s) => s.name).filter((n): n is string => !!n)]);
      const name = nextName(repo, taken);
      const siblings = Object.keys(workers).filter((n) => workers[n].repo === repo);
      const argv = [
        deps.claudeBin ?? "claude", "--no-chrome", "--name", name,
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
        "--settings", workerSettings(deps.nodeBin ?? process.execPath, deps.relayName ?? "me"),
        "--append-system-prompt", reportRule(deps.relayName ?? "me"), "--", instruction,
      ];
      const { session, blockId } = await openWorkerTab({ label: name, cwd: reg[repo].path, argv });
      saveWorkers(workersPath, {
        ...workers,
        [name]: { repo, session, blockId, instruction, startedAt: new Date().toISOString(), model, effort },
      });
      const warning = siblings.length
        ? ` Note: ${siblings.join(", ")} also work in this repo and share the same checkout.`
        : "";
      const settings = settingsLabel(model, effort);
      return `started ${name} in ${repo} (tab ${name})${settings ? ` on ${settings}` : ""}.${warning}`;
    }),

    sessions: serial(async () => {
      const workers = await reconcile();
      const names = Object.keys(workers).sort();
      if (names.length === 0) return "No workers running.";
      const live = await deps.claude.live();
      return names
        .map((n) => {
          const w = workers[n];
          const preview = w.instruction.length > INSTRUCTION_PREVIEW ? `${w.instruction.slice(0, INSTRUCTION_PREVIEW)}...` : w.instruction;
          const settings = settingsLabel(w.model, w.effort);
          return `${n} (${w.repo}${settings ? `, ${settings}` : ""}): ${describe(n, live.find((s) => s.name === n))}\n  started with: ${preview.replace(/\n/g, " ")}`;
        })
        .join("\n");
    }),

    panes: serial(async () => {
      const scan = await track(true);
      const reg = loadRegistry(registryPath);
      const named = new Map<string, string>();
      if (deps.relayBlock) named.set(deps.relayBlock, "me");
      for (const [n, w] of Object.entries(scan.workers)) named.set(w.blockId, n);
      for (const [n, p] of Object.entries(scan.opened)) named.set(p.blockId, n);
      for (const p of others(scan)) named.set(p.blockId, p.name);
      const workerOf = new Map(Object.entries(scan.workers).map(([n, w]) => [w.blockId, w]));
      const openedOf = new Map(Object.values(scan.opened).map((p) => [p.blockId, p]));
      const tabs = new Map<string, string[]>();
      for (const [id, b] of scan.blocks) {
        const name = named.get(id);
        if (!name) continue;
        let line: string;
        if (name === "me") line = `- me: the relay`;
        else {
          const program = await rex(() => deps.rex.program(b.session, id));
          const w = workerOf.get(id);
          const o = openedOf.get(id);
          const kind = w ? `worker in ${w.repo}` : o ? `opened by the relay${o.repo ? ` in ${o.repo}` : ""}` : "yours";
          const cwd = w ? (reg[w.repo]?.path ?? program.cwd) : o ? o.cwd : program.cwd;
          line = `- ${name}: ${kind}, ${running(program.name)}${cwd ? `, in ${oneLine(cwd)}` : ""}`;
        }
        const key = `${b.session} ${b.windowId}`;
        tabs.set(key, [...(tabs.get(key) ?? []), line]);
      }
      if (tabs.size === 0) return "No panes found.";
      return [...tabs]
        .map(([key, lines], i) => `Tab ${i + 1}${key.startsWith(`${scan.relaySession} `) ? "" : " (another Rex session)"}:\n${lines.join("\n")}`)
        .join("\n");
    }),

    logs: serial(async ({ pane, lines }: { pane: string; lines?: number }) => {
      const found = await resolveOne(pane);
      if (typeof found === "string") return found;
      const p = found[1];
      if (p.kind === "other") {
        const message = [`Show ${pane}'s screen in the relay chat?`, `Pane: ${pane}`, `Folder: ${oneLine(p.cwd)}`].join("\n");
        if (!(await deps.confirm(message))) return `The user did not confirm. Nothing from ${pane} was shown.`;
      }
      const count = Math.min(Math.max(1, lines ?? DEFAULT_LOG_LINES), MAX_LOG_LINES);
      const screen = (await rex(() => deps.rex.capture(p.session, p.blockId))).replace(/\n+$/, "");
      return screen.split("\n").slice(-count).join("\n");
    }),

    focus: serial(async ({ pane }: { pane: string }) => {
      const found = await resolveOne(pane);
      if (typeof found === "string") return found;
      const p = found[1];
      const result = await rex(() => deps.rex.focusBlock(p.session, p.blockId, p.windowId ?? ""));
      if (result === "shown") return `showing ${pane} in Rex.`;
      if (result === "no-app") return `selected ${pane}'s tab, but no Rex app window is open to show it. Open Rex to see it.`;
      return `selected ${pane}'s tab in its Rex session. To also switch the Rex window to it, the user can turn on Remote Control in Rex Settings under General.`;
    }),

    place: serial(async ({ pane, next_to, side = "right", ratio }: { pane: string; next_to: string; side?: Side; ratio?: number }) => {
      const pair = await panePair(pane, next_to);
      if (typeof pair === "string") return pair;
      const [moved, anchor] = pair;
      await rex(() => deps.rex.moveBlock(moved.session, moved.blockId, side, anchor.blockId, ratio));
      return `${pane} is now ${placeWords(side, next_to)}.`;
    }),

    ownTab: serial(async ({ pane }: { pane: string }) => {
      const found = await resolveOne(pane);
      if (typeof found === "string") return found;
      const [scan, p] = found;
      const sharing = [...scan.blocks].filter(([id, b]) => b.session === p.session && b.windowId === p.windowId && id !== p.blockId).length;
      if (sharing === 0) return `${pane} already has a tab to itself.`;
      await rex(() => deps.rex.moveToNewTab(p.session, p.blockId, p.label, p.cwd));
      return `${pane} is back in its own tab.`;
    }),

    zoom: serial(async ({ pane, on = true }: { pane: string; on?: boolean }) => {
      const found = await resolveOne(pane);
      if (typeof found === "string") return found;
      const p = found[1];
      await rex(() => deps.rex.zoomBlock(p.session, p.blockId, on));
      return on ? `${pane} now fills its tab.` : `${pane} is back in its split.`;
    }),

    swap: serial(async ({ pane, other }: { pane: string; other: string }) => {
      const pair = await panePair(pane, other);
      if (typeof pair === "string") return pair;
      const [a, b] = pair;
      await rex(() => deps.rex.swapBlocks(a.session, a.blockId, b.blockId));
      return `swapped ${pane} and ${other}.`;
    }),

    showAll: serial(async () => {
      const { workers, blocks } = await track();
      const names = Object.keys(workers).sort((a, b) => workers[a].startedAt.localeCompare(workers[b].startedAt) || a.localeCompare(b));
      const session = names.length ? workers[names[0]].session : "";
      const shown = names.filter((n) => workers[n].session === session);
      if (shown.length < 2) return "show_all needs at least two workers in the same Rex session.";
      const ids = shown.map((n) => workers[n].blockId);
      for (let i = 1; i < ids.length; i++) {
        const [side, anchor] = i === 1 ? (["right", ids[0]] as const) : (["below", ids[i - 2]] as const);
        await rex(() => deps.rex.moveBlock(session, ids[i], side, anchor));
      }
      await rex(() => deps.rex.focusBlock(session, ids[0], blocks.get(ids[0])?.windowId ?? ""));
      const skipped = names.length - shown.length;
      return `showing ${shown.length} workers in one tab: ${shown.join(", ")}.${skipped ? ` ${skipped} in another Rex session were left as they are.` : ""}`;
    }),

    openPane: serial(async (req: { repo?: string; next_to?: string; side?: Side; ratio?: number; command?: string; save_as?: string }) => {
      const side = req.side ?? "right";
      const reg = loadRegistry(registryPath);
      if (req.repo !== undefined && !reg[req.repo]) {
        return `${req.repo} is not registered. Registered repos: ${Object.keys(reg).sort().join(", ") || "none"}.`;
      }
      const scan = await track(true);
      const anchor = req.next_to === undefined ? undefined : await resolve(scan, req.next_to);
      if (typeof anchor === "string") return anchor;
      const repoName = req.repo ?? anchor?.repo;
      if (!anchor && !repoName) return "Say which repo to open it in, or which pane to open it next to.";
      const cwd = repoName ? reg[repoName].path : anchor!.cwd;
      const session = anchor?.session ?? (await rexSession());

      let label = "shell";
      let command: string | undefined;
      let saved = "";
      if (req.command !== undefined) {
        if (!repoName) return "Say which repo the command belongs to; commands are saved per repo.";
        const known = reg[repoName].commands?.[req.command];
        if (known !== undefined) {
          label = req.command;
          command = known;
        } else {
          const name = req.save_as ?? suggestName(req.command);
          const plan = planCommand(reg, repoName, name, req.command);
          if ("error" in plan) return `${plan.error} Nothing run.`;
          const options = ["Run once", `Run and save as ${name}`];
          const message = [
            `Run a command that isn't on ${repoName}'s list?`,
            `Repo: ${repoName} (${cwd})`,
            `Command: ${plan.command}`,
          ].join("\n");
          const choice = await deps.choose(message, options);
          if (choice !== options[0] && choice !== options[1]) return "The user did not allow it. The command was not run.";
          if (choice === options[1]) {
            const error = updateRegistry(registryPath, (current) => {
              const again = planCommand(current, repoName, name, plan.command);
              if ("error" in again) return { reg: current, result: again.error };
              return { reg: setCommand(current, repoName, name, again.command), result: undefined };
            });
            if (error) return `${error} Nothing run.`;
            saved = ` and saved as ${name}`;
          }
          label = name;
          command = plan.command;
        }
      }

      const shell = deps.shell ?? process.env.SHELL ?? "/bin/sh";
      const argv = command === undefined ? undefined : [shell, "-ic", KEEP_SHELL_SCRIPT, shell, command];
      const taken = new Set(["me", ...Object.keys(scan.workers), ...Object.keys(scan.opened), ...[...scan.blocks.values()].map((b) => b.label)]);
      const name = nextName(label, taken);
      const { blockId } = await rex(() =>
        deps.rex.openTerminal({
          session, cwd, label: name, argv,
          anchor: anchor ? { blockId: anchor.blockId, side, ratio: req.ratio } : undefined,
        }),
      );
      savePanes(panesPath, { ...loadPanes(panesPath), [name]: { session, blockId, cwd, ...(repoName ? { repo: repoName } : {}), ...(command ? { command } : {}) } });
      const where = anchor ? placeWords(side, req.next_to!) : "in a new tab";
      if (command === undefined) return `opened an empty terminal ${where}, in ${cwd}, as ${name}.`;
      return `running ${label} (${command}) ${where}, in ${cwd}${saved}, as ${name}. When it stops, the pane stays open as a shell.`;
    }),

    closePane: serial(async ({ pane }: { pane: string }) => {
      const found = await resolveOne(pane);
      if (typeof found === "string") return found;
      const [scan, p] = found;
      if (p.kind === "me") return "The relay cannot close itself.";
      if (p.kind === "worker") return `${pane} is a worker. Use stop to end it, and only when the user asks.`;
      const program = await rex(() => deps.rex.program(p.session, p.blockId));
      const busy = await (deps.hasChildren ?? realHasChildren)(program.pid);
      const emptyShell = p.kind === "opened" && !scan.opened[pane]?.command && isShell(program.name) && !busy;
      if (!emptyShell) {
        const message = [
          "Close this pane?",
          `Pane: ${pane}`,
          `Folder: ${oneLine(p.cwd)}`,
          `Running: ${oneLine(program.name ?? "unknown")}${busy ? ", with programs started from it" : ""}`,
          "Whatever runs in it will be stopped.",
        ].join("\n");
        if (!(await deps.confirm(message))) return `The user did not confirm. ${pane} was left open.`;
      }
      await rex(() => deps.rex.closeBlock(p.session, p.blockId));
      if (p.kind === "opened") {
        const { [pane]: _closed, ...rest } = scan.opened;
        savePanes(panesPath, rest);
      }
      return `closed ${pane}.`;
    }),

    stop: serial(async ({ worker }: { worker: string }) => {
      const workers = await reconcile();
      const w = workers[worker];
      if (!w) return notWorker(worker);
      await rex(() => deps.rex.closeBlock(w.session, w.blockId));
      const { [worker]: _closed, ...rest } = workers;
      saveWorkers(workersPath, rest);
      return `closed ${worker}. Its conversation is kept: claude --resume ${worker} reopens it.`;
    }),
  };
}
