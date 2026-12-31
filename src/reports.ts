import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Report = { id: string; state: string; summary: string; resolved: boolean; title?: string };

const NOT_REPORTS = new Set(["status.json", "relay.json"]);
const STOPPED = "stopped";
const RECENT_TASKS = 5;

const reportFiles = (dir: string) => {
  try {
    return readdirSync(dir).filter((file) => file.endsWith(".json") && !NOT_REPORTS.has(file)).sort();
  } catch {
    return [];
  }
};

const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

export const namesWithReports = (root: string): string[] =>
  existsSync(root) ? readdirSync(root).filter((name) => reportFiles(join(root, name)).length > 0) : [];

export function unaddressed(dir: string): string[] {
  const seen = new Set(read<{ seen?: string[] }>(join(dir, "relay.json"))?.seen);
  return reportFiles(dir)
    .map((file) => read<Report>(join(dir, file)))
    .filter((report): report is Report => !!report && !report.resolved)
    .filter((report) => report.state !== "done" || !seen.has(report.id))
    .map((report) => `${report.state === "done" ? "unread" : report.state}: ${report.summary}`);
}

export function recentTasks(dir: string): string[] {
  const titles = reportFiles(dir)
    .reverse()
    .map((file) => read<Report>(join(dir, file))?.title)
    .filter((title): title is string => typeof title === "string" && title.trim() !== "");
  return [...new Set(titles)].slice(0, RECENT_TASKS);
}

export const deleteReports = (dir: string): void => rmSync(dir, { recursive: true, force: true });

export function markStopped(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, STOPPED), "");
}

export const unmarkStopped = (dir: string): void => rmSync(join(dir, STOPPED), { force: true });

export function deleteStoppedReports(dir: string): void {
  for (const file of [...reportFiles(dir), ...NOT_REPORTS]) rmSync(join(dir, file), { force: true });
}
