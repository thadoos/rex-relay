import type { EngineInterface } from "claude-code";

export type ReportState = "needs-you" | "waiting" | "failed" | "done";
export type SharedFile = { path: string; caption: string; size: number; mtimeMs: number };
export type Report = { id: string; at: number; title: string; body: string; state: ReportState; summary: string; resolved: boolean; files: SharedFile[] };

const NOT_REPORTS = new Set(["status.json", "relay.json"]);

export async function reportsDir($: EngineInterface, relay: string, worker: string): Promise<string> {
  return `${await $.env.get("HOME")}/.claude/relay-reports/${relay}/${worker}`;
}

export const newReportId = (at: number, sequence: number) => `${String(at).padStart(15, "0")}-${String(sequence).padStart(4, "0")}`;

async function isStopped($: EngineInterface, dir: string): Promise<boolean> {
  return (await $.fs.list(dir).catch(() => [])).some((entry) => entry.name === "stopped");
}

export async function writeReport($: EngineInterface, dir: string, report: Report): Promise<void> {
  if (await isStopped($, dir)) return;
  await $.fs.write(`${dir}/${report.id}.json`, JSON.stringify(report));
}

export async function writeStatus($: EngineInterface, dir: string, working: boolean): Promise<void> {
  if (await isStopped($, dir)) return;
  await $.fs.write(`${dir}/status.json`, JSON.stringify({ working, at: await $.clock.now() }));
}

export async function loadReports($: EngineInterface, dir: string): Promise<Report[]> {
  const entries = await $.fs.list(dir).catch(() => []);
  const reports: Report[] = [];
  for (const { name } of entries) {
    if (!name.endsWith(".json") || NOT_REPORTS.has(name)) continue;
    try {
      reports.push(JSON.parse(await $.fs.read(`${dir}/${name}`)) as Report);
    } catch {
      continue;
    }
  }
  return reports.sort((a, b) => a.id.localeCompare(b.id));
}

export async function resolveReports($: EngineInterface, dir: string, matches: (report: Report) => boolean): Promise<void> {
  for (const report of await loadReports($, dir)) {
    if (!report.resolved && matches(report)) await writeReport($, dir, { ...report, resolved: true });
  }
}
