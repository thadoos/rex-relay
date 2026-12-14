import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function loadStore<T>(file: string, forgetHint: string): Record<string, T> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, T>;
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${(error as Error).message}). Delete it to ${forgetHint}.`);
  }
}

export function saveStore<T>(file: string, entries: Record<string, T>): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(entries, null, 2) + "\n");
  renameSync(temp, file);
}

export function nextName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
