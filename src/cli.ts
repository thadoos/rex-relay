import { parseArgs } from "node:util";
import { relayHome, reposFile } from "./paths.ts";
import {
  findByPath,
  loadRegistry,
  planAdd,
  removeRepo,
  resolveRepoPath,
  saveRegistry,
  setDesc,
  type Registry,
} from "./registry.ts";

const USAGE = `usage:
  relay-repos add [path] [--name <name>] [--desc <text>]
  relay-repos rm [name]
  relay-repos desc [name] <text>
  relay-repos ls`;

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
  let path: string;
  try {
    path = await resolveRepoPath(positionals[0] ?? ".");
  } catch {
    throw new CliError(`${positionals[0]} does not exist.`);
  }
  const reg = loadRegistry(file);
  const plan = planAdd(reg, { path, name: values.name, desc: values.desc });
  if ("error" in plan) throw new CliError(plan.error);
  saveRegistry(file, { ...reg, [plan.name]: plan.repo });
  return `registered ${plan.name} -> ${path}`;
}

async function rm(args: string[]): Promise<string> {
  if (args.length > 1) throw new CliError(USAGE);
  const reg = loadRegistry(file);
  const name = args[0] ?? (await currentName(reg));
  requireRegistered(reg, name);
  saveRegistry(file, removeRepo(reg, name));
  return `removed ${name}`;
}

async function desc(args: string[]): Promise<string> {
  if (args.length < 1 || args.length > 2) throw new CliError(USAGE);
  const reg = loadRegistry(file);
  const name = args.length === 2 ? args[0] : await currentName(reg);
  requireRegistered(reg, name);
  saveRegistry(file, setDesc(reg, name, args[args.length - 1]));
  return `${name}: ${args[args.length - 1]}`;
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
