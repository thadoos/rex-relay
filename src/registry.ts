import type { Effort } from "./worker-settings.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type Repo = { path: string; desc?: string; commands?: Record<string, string>; model?: string; effort?: Effort; remote?: boolean };
export type Registry = Record<string, Repo>;
export type AddRequest = { path: string; name?: string; desc?: string };

export const NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
export const MAX_DESC_LENGTH = 200;
const LOCK_STALE_MS = 30_000;
export const MAX_COMMAND_LENGTH = 300;
const BLANK_LOOKING = /[\p{Default_Ignorable_Code_Point}\u2800\u3164\uFFA0\u115F\u1160]|(?! )\p{Z}/u;
export const HIDDEN_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const run = promisify(execFile);

export function loadRegistry(file: string): Registry {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Registry;
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${(error as Error).message}). Fix or delete it.`);
  }
}

export function cleanDesc(desc: string | undefined): string | undefined {
  const flat = desc?.replace(/[\s\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, MAX_DESC_LENGTH);
  return flat ? flat : undefined;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function updateRegistry<T>(
  file: string,
  change: (reg: Registry) => { reg: Registry; result: T },
  opts: { waitMs?: number } = {},
): T {
  const lock = `${file}.lock`;
  const deadline = Date.now() + (opts.waitMs ?? 5_000);
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmdirSync(lock);
      } catch {}
      if (Date.now() > deadline) throw new Error(`${file} is locked by another relay-repos or relay. Try again.`);
      sleep(20);
    }
  }
  try {
    const { reg, result } = change(loadRegistry(file));
    saveRegistry(file, reg);
    return result;
  } finally {
    rmdirSync(lock);
  }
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
  if (HIDDEN_CHARS.test(req.path)) {
    return { error: `The path ${JSON.stringify(req.path)} contains control or invisible characters. Rename the folder first.` };
  }
  const existing = findByPath(reg, req.path);
  if (existing) return { error: `${req.path} is already registered as ${existing}.` };
  if (reg[name]) {
    return { error: `The name ${name} is taken by ${reg[name].path}. Pick another with --name.` };
  }
  const desc = cleanDesc(req.desc);
  const repo: Repo = desc ? { path: req.path, desc } : { path: req.path };
  return { name, repo };
}

export function removeRepo(reg: Registry, name: string): Registry {
  const { [name]: _removed, ...rest } = reg;
  return rest;
}

export function setDesc(reg: Registry, name: string, desc: string): Registry {
  return { ...reg, [name]: { ...reg[name], desc: cleanDesc(desc) } };
}

export function checkCommand(command: string): { command: string } | { error: string } {
  const trimmed = command.trim();
  if (!trimmed) return { error: "The command is empty." };
  if (HIDDEN_CHARS.test(trimmed)) {
    return { error: "The command contains line breaks or invisible characters. Use a single line." };
  }
  if (BLANK_LOOKING.test(trimmed) || / {4,}/.test(trimmed)) {
    return { error: "The command contains unusual spacing or blank-looking characters that could hide part of it. Use plain spaces." };
  }
  if (trimmed.length > MAX_COMMAND_LENGTH) {
    return { error: `The command is longer than ${MAX_COMMAND_LENGTH} characters, too long to show in full.` };
  }
  return { command: trimmed };
}

export function planCommand(
  reg: Registry,
  repo: string,
  name: string,
  command: string,
): { command: string } | { error: string } {
  if (!reg[repo]) return { error: `No repo named ${repo}.` };
  if (!NAME_PATTERN.test(name)) {
    return { error: `"${name}" is not a valid command name. Use letters, digits, _ and -, not starting with -.` };
  }
  const checked = checkCommand(command);
  if ("error" in checked) return checked;
  const existing = reg[repo].commands?.[name];
  if (existing !== undefined && existing !== checked.command) {
    return { error: `${repo} already has a command named ${name}: ${existing}. Remove it first or pick another name.` };
  }
  return { command: checked.command };
}

export function setCommand(reg: Registry, repo: string, name: string, command: string): Registry {
  return { ...reg, [repo]: { ...reg[repo], commands: { ...reg[repo].commands, [name]: command } } };
}

export function removeCommand(reg: Registry, repo: string, name: string): Registry {
  const { [name]: _removed, ...rest } = reg[repo].commands ?? {};
  return { ...reg, [repo]: { ...reg[repo], commands: rest } };
}
