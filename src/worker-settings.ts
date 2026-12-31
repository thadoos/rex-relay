import { existsSync, readFileSync } from "node:fs";
import { saveStore } from "./store.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const SUGGEST_MODES = ["auto", "ask", "off"] as const;
export type SuggestMode = (typeof SUGGEST_MODES)[number];
export type WorkerDefaults = { model?: string; effort?: Effort; remote?: boolean; suggest?: SuggestMode };

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._[\]-]*$/;

export function settingsError(model?: string, effort?: string, suggest?: string): string | null {
  if (model !== undefined && !MODEL_PATTERN.test(model)) return `"${model}" is not a valid model name.`;
  if (effort !== undefined && !(EFFORTS as readonly string[]).includes(effort)) return `effort must be one of ${EFFORTS.join(", ")}.`;
  if (suggest !== undefined && !(SUGGEST_MODES as readonly string[]).includes(suggest)) return `suggest must be one of ${SUGGEST_MODES.join(", ")}.`;
  return null;
}

export const settingsLabel = (model?: string, effort?: string, remote?: boolean) =>
  [model, effort && `effort ${effort}`, remote !== undefined && `Remote Control ${remote ? "on" : "off"}`].filter(Boolean).join(", ");

export function loadDefaults(file: string): WorkerDefaults {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as WorkerDefaults;
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${(error as Error).message}). Delete it to clear the worker defaults.`);
  }
}

export const saveDefaults = (file: string, defaults: WorkerDefaults): void => saveStore(file, defaults);
