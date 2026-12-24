import { loadStore, saveStore } from "./store.ts";

export type Worker = {
  repo: string;
  blockId: string;
  instruction: string;
  startedAt: string;
  model?: string;
  effort?: string;
  remote?: boolean;
};
export type Workers = Record<string, Worker>;

export const loadWorkers = (file: string): Workers => loadStore<Worker>(file, "forget all workers");
export const saveWorkers = (file: string, workers: Workers): void => saveStore(file, workers);
