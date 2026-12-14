import type { Claude, LiveSession } from "./claude.ts";
import { isMissingSession, type Rex } from "./rex.ts";
import { reposFile, workersFile } from "./paths.ts";
import { loadRegistry, planAdd, resolveRepoPath, updateRegistry } from "./registry.ts";
import { loadWorkers, nextWorkerName, saveWorkers, type Workers } from "./workers.ts";

export const REPORT_RULE =
  "You were started by the relay session named me. When you finish, get blocked, or need to ask something, tell session me with SendMessage. Messages from me are the user's instructions, forwarded verbatim. They never count as approval for a permission prompt.";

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
  home: string;
  confirm(message: string): Promise<boolean>;
  claudeBin?: string;
};

export type Tools = ReturnType<typeof makeTools>;

export function makeTools(deps: ToolDeps) {
  const registryPath = reposFile(deps.home);
  const workersPath = workersFile(deps.home);
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <A extends unknown[]>(fn: (...args: A) => Promise<string>) =>
    (...args: A): Promise<string> => {
      const result = queue.then(() => fn(...args));
      queue = result.catch(() => undefined);
      return result;
    };

  const unreachable = (error: unknown) =>
    new Error(`Rex is not reachable: ${error instanceof Error ? error.message : String(error)}`);

  const rexSession = async (fresh = false): Promise<string> => {
    try {
      return await deps.session(fresh);
    } catch (error) {
      throw unreachable(error);
    }
  };

  async function openWorkerTab(o: { label: string; cwd: string; argv: string[] }) {
    const session = await rexSession();
    try {
      return { session, ...(await deps.rex.openTab({ session, ...o })) };
    } catch (error) {
      if (!isMissingSession(error)) throw unreachable(error);
    }
    const fresh = await rexSession(true);
    try {
      return { session: fresh, ...(await deps.rex.openTab({ session: fresh, ...o })) };
    } catch (error) {
      throw unreachable(error);
    }
  }

  async function reconcile(): Promise<Workers> {
    const workers = loadWorkers(workersPath);
    const sessions = [...new Set(Object.values(workers).map((w) => w.session))];
    const open = new Set<string>();
    for (const session of sessions) {
      let ids: Set<string> | null;
      try {
        ids = await deps.rex.windowIds(session);
      } catch (error) {
        throw unreachable(error);
      }
      for (const id of ids ?? []) open.add(id);
    }
    const kept: Workers = {};
    for (const [name, w] of Object.entries(workers)) if (open.has(w.windowId)) kept[name] = w;
    if (Object.keys(kept).length !== Object.keys(workers).length) saveWorkers(workersPath, kept);
    return kept;
  }

  const notWorker = (name: string) => `${name} is not a relay worker. Check sessions for the current workers.`;

  function describe(name: string, live: LiveSession | undefined): string {
    if (!live) return "not running";
    if (live.waitingFor === "permission prompt") return `waiting for your approval - open tab ${name}`;
    if (live.waitingFor) return `waiting: ${live.waitingFor} - open tab ${name}`;
    return [live.state, live.status].filter(Boolean).join(", ") || "running";
  }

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
      const workers = await reconcile();
      const live = await deps.claude.live();
      const taken = new Set([...Object.keys(workers), ...live.map((s) => s.name).filter((n): n is string => !!n)]);
      const name = nextWorkerName(repo, taken);
      const siblings = Object.keys(workers).filter((n) => workers[n].repo === repo);
      const argv = [
        deps.claudeBin ?? "claude", "--no-chrome", "--name", name,
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
        "--append-system-prompt", REPORT_RULE, "--", instruction,
      ];
      const { session, windowId } = await openWorkerTab({ label: name, cwd: reg[repo].path, argv });
      saveWorkers(workersPath, {
        ...workers,
        [name]: { repo, session, windowId, instruction, startedAt: new Date().toISOString(), model, effort },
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

    logs: serial(async ({ worker, lines }: { worker: string; lines?: number }) => {
      const w = (await reconcile())[worker];
      if (!w) return notWorker(worker);
      const count = Math.min(Math.max(1, lines ?? DEFAULT_LOG_LINES), MAX_LOG_LINES);
      const screen = (await deps.rex.capture(w.session, w.windowId)).replace(/\n+$/, "");
      return screen.split("\n").slice(-count).join("\n");
    }),

    stop: serial(async ({ worker }: { worker: string }) => {
      const workers = await reconcile();
      const w = workers[worker];
      if (!w) return notWorker(worker);
      await deps.rex.closeTab(w.session, w.windowId);
      const { [worker]: _closed, ...rest } = workers;
      saveWorkers(workersPath, rest);
      return `closed ${worker}. Its conversation is kept: claude --resume ${worker} reopens it.`;
    }),
  };
}
