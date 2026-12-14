import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type Repo = { path: string; desc?: string };
export type Registry = Record<string, Repo>;
export type AddRequest = { path: string; name?: string; desc?: string };

export const NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

const run = promisify(execFile);

export function loadRegistry(file: string): Registry {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as Registry;
}

export function saveRegistry(file: string, reg: Registry): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(reg, null, 2) + "\n");
  renameSync(temp, file);
}

export async function resolveRepoPath(input: string): Promise<string> {
  const real = realpathSync(input);
  try {
    const { stdout } = await run("git", ["-C", real, "rev-parse", "--show-toplevel"]);
    return realpathSync(stdout.trim());
  } catch {
    return real;
  }
}

export function defaultName(path: string): string {
  const name = basename(path).replace(/[^A-Za-z0-9_-]/g, "-");
  return /^[A-Za-z0-9_]/.test(name) ? name : `_${name.slice(1)}`;
}

export function findByPath(reg: Registry, path: string): string | undefined {
  return Object.keys(reg).find((name) => reg[name].path === path);
}

export function planAdd(
  reg: Registry,
  req: AddRequest,
): { name: string; repo: Repo } | { error: string } {
  const name = req.name ?? defaultName(req.path);
  if (!NAME_PATTERN.test(name)) {
    return { error: `"${name}" is not a valid name. Use letters, digits, _ and -, not starting with -.` };
  }
  const existing = findByPath(reg, req.path);
  if (existing) return { error: `${req.path} is already registered as ${existing}.` };
  if (reg[name]) {
    return { error: `The name ${name} is taken by ${reg[name].path}. Pick another with --name.` };
  }
  const repo: Repo = req.desc ? { path: req.path, desc: req.desc } : { path: req.path };
  return { name, repo };
}

export function removeRepo(reg: Registry, name: string): Registry {
  const { [name]: _removed, ...rest } = reg;
  return rest;
}

export function setDesc(reg: Registry, name: string, desc: string): Registry {
  return { ...reg, [name]: { ...reg[name], desc } };
}
