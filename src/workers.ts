import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export type Worker = {
  repo: string;
  session: string;
  windowId: string;
  instruction: string;
  startedAt: string;
  model?: string;
  effort?: string;
};
export type Workers = Record<string, Worker>;

export function loadWorkers(file: string): Workers {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Workers;
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${(error as Error).message}). Delete it to forget all workers.`);
  }
}

export function saveWorkers(file: string, workers: Workers): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(workers, null, 2) + "\n");
  renameSync(temp, file);
}

export function nextWorkerName(repo: string, taken: Set<string>): string {
  if (!taken.has(repo)) return repo;
  let n = 2;
  while (taken.has(`${repo}-${n}`)) n++;
  return `${repo}-${n}`;
}
