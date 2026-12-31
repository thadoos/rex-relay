import type { EngineInterface } from "claude-code";
import { expired, isWorkerName, parseReport, reportsRoot, type Note, type Report, type Worker } from "./reports";

const NOT_REPORTS = new Set(["status.json", "relay.json"]);
const WORKING_EXPIRES_MS = 86_400_000;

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
  const idle = { working: false, at: 0 };
  const status = files.includes("status.json") ? await json($, `${dir}/status.json`, idle) : idle;
  const isWorking = status.working === true && (await $.clock.now()) - (status.at ?? 0) < WORKING_EXPIRES_MS;
  const note = files.includes("relay.json") ? await json<Note>($, `${dir}/relay.json`, { address: "", seen: [] }) : { address: "", seen: [] };
  return { name, working: isWorking, address: note.address ?? "", seen: note.seen ?? [], reports };
}

export async function loadWorkers($: EngineInterface): Promise<Worker[]> {
  const base = await root($);
  const workers: Worker[] = [];
  for (const entry of await entries($, base)) {
    if (entry.kind !== "dir" || !isWorkerName(entry.name)) continue;
    const dir = `${base}/${entry.name}`;
    if ((await entries($, dir)).some((file) => file.name === "stopped")) continue;
    const worker = await loadWorker($, dir, entry.name);
    if (worker.reports.length || worker.working) workers.push(worker);
  }
  return workers.sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveSession($: EngineInterface): Promise<void> {
  await $.fs.write(`${await root($)}/session.json`, JSON.stringify({ id: await $.session.id(), cwd: await $.session.root() }));
}

export async function writeNote($: EngineInterface, name: string, note: Note): Promise<void> {
  await $.fs.write(`${await root($)}/${name}/relay.json`, JSON.stringify(note));
}

export async function deleteReports($: EngineInterface, name: string, ids: string[]): Promise<void> {
  if (!isWorkerName(name)) return;
  const dir = `${await root($)}/${name}`;
  for (const id of ids) await $.fs.remove(`${dir}/${id}.json`).catch(() => undefined);
  const left = (await entries($, dir)).map((entry) => entry.name);
  if (left.some((file) => file.endsWith(".json") && !NOT_REPORTS.has(file))) return;
  for (const file of left) await $.fs.remove(`${dir}/${file}`).catch(() => undefined);
  await $.fs.remove(dir).catch(() => undefined);
}

export async function sweepReports($: EngineInterface): Promise<void> {
  const base = await root($);
  const now = await $.clock.now();
  for (const entry of await entries($, base)) {
    if (entry.kind !== "dir" || !isWorkerName(entry.name)) continue;
    const worker = await loadWorker($, `${base}/${entry.name}`, entry.name);
    const old = expired(worker, now);
    if (old.length || (!worker.working && !worker.reports.length)) await deleteReports($, entry.name, old.map((report) => report.id));
  }
}
