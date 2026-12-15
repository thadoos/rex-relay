import type { EngineInterface } from "claude-code";
import { expired, isWorkerName, parseReport, reportsRoot, type Note, type Report, type Worker } from "./reports";

const NOT_REPORTS = new Set(["status.json", "relay.json"]);

async function root($: EngineInterface): Promise<string> {
  return reportsRoot((await $.env.get("HOME")) ?? "", (await $.env.get("RELAY_NAME")) || "me");
}

async function entries($: EngineInterface, path: string) {
  return $.fs.list(path).catch(() => []);
}

async function json<T>($: EngineInterface, path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await $.fs.read(path)) as T;
  } catch {
    return fallback;
  }
}

async function loadWorker($: EngineInterface, dir: string, name: string): Promise<Worker> {
  const files = (await entries($, dir)).map((entry) => entry.name);
  const reports: Report[] = [];
  for (const file of files) {
    if (!file.endsWith(".json") || NOT_REPORTS.has(file)) continue;
    const report = parseReport(await $.fs.read(`${dir}/${file}`).catch(() => ""));
    if (report) reports.push(report);
  }
  reports.sort((a, b) => a.id.localeCompare(b.id));
  const status = files.includes("status.json") ? await json($, `${dir}/status.json`, { working: false }) : { working: false };
  const note = files.includes("relay.json") ? await json<Note>($, `${dir}/relay.json`, { address: "", seen: [] }) : { address: "", seen: [] };
  return { name, working: status.working === true, address: note.address ?? "", seen: note.seen ?? [], reports };
}

export async function loadWorkers($: EngineInterface): Promise<Worker[]> {
  const base = await root($);
  const workers: Worker[] = [];
  for (const entry of await entries($, base)) {
    if (entry.kind !== "dir" || !isWorkerName(entry.name)) continue;
    const worker = await loadWorker($, `${base}/${entry.name}`, entry.name);
    if (worker.reports.length || worker.working) workers.push(worker);
  }
  return workers.sort((a, b) => a.name.localeCompare(b.name));
}

export async function writeNote($: EngineInterface, name: string, note: Note): Promise<void> {
  await $.fs.write(`${await root($)}/${name}/relay.json`, JSON.stringify(note));
}

export async function deleteWorker($: EngineInterface, name: string): Promise<void> {
  if (!isWorkerName(name)) return;
  const dir = `${await root($)}/${name}`;
  for (const entry of await entries($, dir)) await $.fs.remove(`${dir}/${entry.name}`).catch(() => undefined);
  await $.fs.remove(dir).catch(() => undefined);
}

export async function sweepReports($: EngineInterface): Promise<void> {
  const base = await root($);
  const now = await $.clock.now();
  for (const entry of await entries($, base)) {
    if (entry.kind !== "dir" || !isWorkerName(entry.name)) continue;
    const worker = await loadWorker($, `${base}/${entry.name}`, entry.name);
    const old = expired(worker, now);
    for (const report of old) await $.fs.remove(`${base}/${entry.name}/${report.id}.json`).catch(() => undefined);
    if (!worker.working && old.length === worker.reports.length) await deleteWorker($, entry.name);
  }
}
