import type { Report, ReportState, Row, SharedFile, Status, Worker } from "../types";

export type { Note, Report, ReportState, Row, SharedFile, Status, Worker } from "../types";

export const WEEK = 7 * 86_400_000;

export const STATUS_LOOK: Record<Status, { symbol: string; label: string; color: string }> = {
  "needs-you": { symbol: "●", label: "NEEDS YOU", color: "yellow" },
  failed: { symbol: "✕", label: "FAILED", color: "red" },
  working: { symbol: "…", label: "WORKING", color: "cyan" },
  done: { symbol: "✓", label: "DONE", color: "green" },
  quiet: { symbol: " ", label: "QUIET", color: "gray" },
};

const STATES: ReportState[] = ["needs-you", "waiting", "failed", "done"];
const ORDER: Status[] = ["needs-you", "failed", "working", "done", "quiet"];

export const reportsRoot = (home: string, relay: string) => `${home}/.claude/relay-reports/${relay}`;

export const isWorkerName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);

const isSharedFile = (value: Partial<SharedFile> | null): value is SharedFile =>
  typeof value?.path === "string" && typeof value.caption === "string" && typeof value.size === "number" && typeof value.mtimeMs === "number";

export function parseReport(text: string): Report | null {
  try {
    const value = JSON.parse(text) as Partial<Report>;
    const strings = [value.id, value.title, value.body, value.summary].every((field) => typeof field === "string");
    if (!strings || typeof value.at !== "number" || !STATES.includes(value.state!)) return null;
    const files = Array.isArray(value.files) ? value.files.filter(isSharedFile) : [];
    return { id: value.id!, at: value.at, title: value.title!, body: value.body!, state: value.state!, summary: value.summary!, resolved: value.resolved === true, files };
  } catch {
    return null;
  }
}

export const isOpen = (report: Report) => !report.resolved && report.state !== "done";

export const isPending = (report: Report, seen: string[]) => isOpen(report) || (!report.resolved && !seen.includes(report.id));

export const pendingReports = (worker: Worker) => worker.reports.filter((report) => isPending(report, worker.seen));

export function boardRow(worker: Worker): Row {
  const open = worker.reports.filter(isOpen);
  const questions = open.filter((report) => report.state !== "failed");
  const row = (status: Status, list: Report[] = []): Row => {
    const summary = list.at(-1)?.summary ?? "";
    return { name: worker.name, status, summary: list.length > 1 ? `${summary} (+${list.length - 1})` : summary };
  };
  if (questions.length) return row("needs-you", questions);
  if (open.length) return row("failed", open);
  if (worker.working) return row("working");
  const unseen = pendingReports(worker);
  return unseen.length ? row("done", unseen) : row("quiet", worker.reports.slice(-1));
}

export const boardRows = (workers: Worker[]) =>
  workers.map(boardRow).sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.name.localeCompare(b.name));

export const expired = (worker: Worker, now: number) =>
  worker.reports.filter((report) => !isOpen(report) && (report.resolved || worker.seen.includes(report.id)) && now - report.at > WEEK);

export const listedReports = (worker: Worker, history: boolean) => (history ? worker.reports : worker.reports.filter(isOpen));

export function describeWorker(worker: Worker): string {
  const head = `## ${worker.name}: ${STATUS_LOOK[boardRow(worker).status].label}${worker.working ? " (working)" : ""}`;
  const reports = worker.reports.filter(isOpen).map((report) => `### ${report.state}: ${report.summary}\n${report.body}`);
  return [head, ...reports].join("\n\n");
}
