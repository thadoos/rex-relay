import { parseArgs } from "node:util";
import { defaultsFile, relayHome, reposFile } from "./paths.ts";
import { loadDefaults, saveDefaults, settingsError, settingsLabel, type Effort, type SuggestMode } from "./worker-settings.ts";
import {
  findByPath,
  loadRegistry,
  planAdd,
  planCommand,
  removeCommand,
  setCommand,
  removeRepo,
  resolveRepoPath,
  setDesc,
  updateRegistry,
  type Registry,
} from "./registry.ts";

const USAGE = `usage:
  relay-repos add [path] [--name <name>] [--desc <text>]
  relay-repos rm [name]
  relay-repos desc [name] <text>
  relay-repos ls
  relay-repos cmd add <name> <command> [--repo <repo>]
  relay-repos cmd rm <name> [--repo <repo>]
  relay-repos cmd ls [--repo <repo>]
  relay-repos defaults [--repo <repo>] [--model <model>] [--effort <level>] [--remote <on|off>] [--suggest <auto|ask|off>] [--clear]`;

class CliError extends Error {}

const file = reposFile(relayHome());

async function currentName(reg: Registry): Promise<string> {
  const path = await resolveRepoPath(".");
  const name = findByPath(reg, path);
  if (!name) throw new CliError(`${path} is not registered. Pass a name.`);
  return name;
}

function requireRegistered(reg: Registry, name: string): void {
  if (!reg[name]) throw new CliError(`No repo named ${name}. See relay-repos ls.`);
}

async function add(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: "string" }, desc: { type: "string" } },
  });
  if (positionals.length > 1) throw new CliError(USAGE);
  const target = positionals[0] ?? ".";
  let path: string;
  try {
    path = await resolveRepoPath(target);
  } catch (error) {
    throw new CliError(`Cannot open ${target}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  return updateRegistry(file, (reg) => {
    const plan = planAdd(reg, { path, name: values.name, desc: values.desc });
    if ("error" in plan) throw new CliError(plan.error);
    return { reg: { ...reg, [plan.name]: plan.repo }, result: `registered ${plan.name} -> ${path}` };
  });
}

async function rm(args: string[]): Promise<string> {
  if (args.length > 1) throw new CliError(USAGE);
  const name = args[0] ?? (await currentName(loadRegistry(file)));
  return updateRegistry(file, (reg) => {
    requireRegistered(reg, name);
    return { reg: removeRepo(reg, name), result: `removed ${name}` };
  });
}

async function desc(args: string[]): Promise<string> {
  if (args.length < 1 || args.length > 2) throw new CliError(USAGE);
  const name = args.length === 2 ? args[0] : await currentName(loadRegistry(file));
  return updateRegistry(file, (reg) => {
    requireRegistered(reg, name);
    const next = setDesc(reg, name, args[args.length - 1]);
    return { reg: next, result: `${name}: ${next[name].desc ?? ""}` };
  });
}

function ls(): string {
  const reg = loadRegistry(file);
  const names = Object.keys(reg).sort();
  if (names.length === 0) return "No repos registered. Run relay-repos add inside a repo.";
  const width = Math.max(...names.map((n) => n.length));
  return names
    .map((n) => `${n.padEnd(width)}  ${reg[n].path}${reg[n].desc ? `  - ${reg[n].desc}` : ""}`)
    .join("\n");
}

async function cmd(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { repo: { type: "string" } } });
  const [action, name, command, ...extra] = positionals;
  const repo = values.repo ?? (await currentName(loadRegistry(file)));
  if (action === "ls" && !name) {
    const reg = loadRegistry(file);
    requireRegistered(reg, repo);
    const commands = Object.entries(reg[repo].commands ?? {});
    if (commands.length === 0) return `${repo} has no saved commands.`;
    const width = Math.max(...commands.map(([n]) => n.length));
    return commands.map(([n, c]) => `${n.padEnd(width)}  ${c}`).join("\n");
  }
  if (action === "add" && name && command !== undefined && extra.length === 0) {
    return updateRegistry(file, (reg) => {
      requireRegistered(reg, repo);
      const plan = planCommand(reg, repo, name, command);
      if ("error" in plan) throw new CliError(plan.error);
      return { reg: setCommand(reg, repo, name, plan.command), result: `${repo}: saved ${name} -> ${plan.command}` };
    });
  }
  if (action === "rm" && name && command === undefined) {
    return updateRegistry(file, (reg) => {
      requireRegistered(reg, repo);
      if (reg[repo].commands?.[name] === undefined) throw new CliError(`${repo} has no command named ${name}.`);
      return { reg: removeCommand(reg, repo, name), result: `${repo}: removed ${name}` };
    });
  }
  throw new CliError(USAGE);
}

function showDefaults(): string {
  const all = loadDefaults(defaultsFile(relayHome()));
  const reg = loadRegistry(file);
  const lines = [`all repos: ${settingsLabel(all.model, all.effort, all.remote) || "Claude Code default"}`, `model suggestions: ${all.suggest ?? "off"}`];
  for (const name of Object.keys(reg).sort()) {
    const label = settingsLabel(reg[name].model, reg[name].effort, reg[name].remote);
    if (label) lines.push(`${name}: ${label}`);
  }
  return lines.join("\n");
}

async function defaults(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    options: { repo: { type: "string" }, model: { type: "string" }, effort: { type: "string" }, remote: { type: "string" }, suggest: { type: "string" }, clear: { type: "boolean" } },
  });
  if (positionals.length > 0) throw new CliError(USAGE);
  const { repo, model, effort, remote, suggest, clear } = values;
  if (clear && (model !== undefined || effort !== undefined || remote !== undefined || suggest !== undefined)) throw new CliError("Use --clear on its own.");
  if (suggest !== undefined && repo !== undefined) throw new CliError("--suggest applies to all repos; use it without --repo.");
  if (!clear && model === undefined && effort === undefined && remote === undefined && suggest === undefined) {
    if (repo !== undefined) throw new CliError(USAGE);
    return showDefaults();
  }
  if (remote !== undefined && remote !== "on" && remote !== "off") throw new CliError("--remote must be on or off.");
  const invalid = settingsError(model, effort, suggest);
  if (invalid) throw new CliError(invalid);
  const change = <T extends { model?: string; effort?: Effort; remote?: boolean; suggest?: SuggestMode }>(current: T): T => {
    if (clear) {
      const { model: _m, effort: _e, remote: _r, suggest: _s, ...rest } = current;
      return rest as T;
    }
    return { ...current, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort: effort as Effort } : {}), ...(remote !== undefined ? { remote: remote === "on" } : {}), ...(suggest !== undefined ? { suggest: suggest as SuggestMode } : {}) };
  };
  if (repo === undefined) {
    const path = defaultsFile(relayHome());
    const next = change(loadDefaults(path));
    saveDefaults(path, next);
    return `all repos: ${settingsLabel(next.model, next.effort, next.remote) || "Claude Code default"}${next.suggest ? `\nmodel suggestions: ${next.suggest}` : ""}`;
  }
  return updateRegistry(file, (reg) => {
    requireRegistered(reg, repo);
    const next = change(reg[repo]);
    return { reg: { ...reg, [repo]: next }, result: `${repo}: ${settingsLabel(next.model, next.effort, next.remote) || "uses the relay-wide default"}` };
  });
}

async function main(argv: string[]): Promise<string> {
  const [command, ...rest] = argv;
  switch (command) {
    case "add":
      return add(rest);
    case "rm":
      return rm(rest);
    case "desc":
      return desc(rest);
    case "ls":
      return ls();
    case "cmd":
      return cmd(rest);
    case "defaults":
      return defaults(rest);
    default:
      throw new CliError(USAGE);
  }
}

try {
  console.log(await main(process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
