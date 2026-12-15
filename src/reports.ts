import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

type Report = { id: string; state: string; summary: string; resolved: boolean };

const NOT_REPORTS = new Set(["status.json", "relay.json"]);

const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};

export const namesWithReports = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);

export function unaddressed(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const seen = new Set(read<{ seen?: string[] }>(join(dir, "relay.json"))?.seen);
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json") && !NOT_REPORTS.has(file))
    .sort()
    .map((file) => read<Report>(join(dir, file)))
    .filter((report): report is Report => !!report && !report.resolved)
    .filter((report) => report.state !== "done" || !seen.has(report.id))
    .map((report) => `${report.state === "done" ? "unread" : report.state}: ${report.summary}`);
}

export const deleteReports = (dir: string): void => rmSync(dir, { recursive: true, force: true });
