import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { KEEP_SHELL_SCRIPT, makeTools, REPORT_RULE, WORKER_MOD } from "../src/tools.ts";
import { nextName } from "../src/store.ts";
import { loadRegistry, saveRegistry } from "../src/registry.ts";
import type { Process, Rex } from "../src/rex.ts";
import type { Clock } from "../src/terminal.ts";
import { ExecError } from "../src/exec.ts";
import { loadWorkers } from "../src/workers.ts";
import type { LiveSession } from "../src/claude.ts";

type Pane = { session: string; windowId: string; label: string; cwd: string; argv: string[]; screen: string; program?: string; pid?: number; canonical?: boolean };

const programOf = (p: Pane) => {
  if (p.program) return p.program;
  if (p.argv.length === 0) return "zsh";
  if (p.argv[2] === KEEP_SHELL_SCRIPT) return p.argv.at(-1)!.split(" ")[0];
  return p.argv[0].split("/").at(-1)!;
};

const missing = () => new ExecError("session target not found", 3);

const fakeRex = () => {
  const windows = new Map<string, Pane>();
  const labels = new Map<string, string>([["session:main", "main"], ["session:api", "api"]]);
  const ops: string[] = [];
  let n = 0;
  let own = 0;
  const emptied = new Set<string>();
  const ended: string[] = [];
  const hasPanes = (session: string) => [...windows.values()].some((p) => p.session === session);
  const exists = (session: string) => hasPanes(session) || emptied.has(session);
  const paneIn = (session: string, id: string) => {
    const p = windows.get(id);
    if (p?.session !== session) throw new ExecError(`block ${id} not found in ${session}`, 3);
    return p;
  };
  const rex: Rex = {
    async sessions() {
      return [...new Set([...[...windows.values()].map((p) => p.session), ...emptied])].map((id) => ({ id, label: labels.get(id) ?? id }));
    },
    async newSession(o) {
      const session = `session:${o.label}`;
      labels.set(session, o.label);
      const blockId = o.tab === undefined ? `block:init-${o.label}` : `block:${++n}`;
      const windowId = blockId.replace("block:", "window:");
      windows.set(blockId, { session, windowId, label: o.tab ?? "", cwd: o.cwd, argv: o.argv ?? [], screen: "" });
      ops.push(`new ${o.label} ${o.cwd}${o.tab ? ` ${o.tab}` : ""}${o.argv?.length ? ` :: ${o.argv.at(-1)}` : ""}`);
      return { session, windowId, blockId };
    },
    async openTab(o) {
      if (!exists(o.session)) throw missing();
      n++;
      windows.set(`block:${n}`, { ...o, windowId: `window:${n}`, screen: "" });
      return { windowId: `window:${n}`, blockId: `block:${n}` };
    },
    async blocks(session) {
      if (!exists(session)) return null;
      return new Map([...windows].filter(([, p]) => p.session === session).map(([id, p]) => [id, { windowId: p.windowId, label: p.label }]));
    },
    async program(s, id) {
      const p = paneIn(s, id);
      return { name: programOf(p), cwd: p.cwd, pid: p.pid ?? 100 };
    },
    async input(s, id) {
      const p = paneIn(s, id);
      const mode = p.canonical ?? programOf(p) !== "zsh";
      return { echo: mode, canonical: mode };
    },
    async sendText(s, id, text) {
      paneIn(s, id);
      ops.push(`type ${id} ${text}`);
    },
    async sendKey(s, id, key) {
      paneIn(s, id);
      ops.push(`key ${id} ${key}`);
    },
    async capture(s, id) {
      return paneIn(s, id).screen;
    },
    async closeBlock(s, id) {
      paneIn(s, id);
      windows.delete(id);
      if (!hasPanes(s)) emptied.add(s);
      ops.push(`close ${id}`);
    },
    async closeIfEmpty(session) {
      if (hasPanes(session)) return false;
      emptied.delete(session);
      ended.push(session);
      return true;
    },
    async closeSession(session) {
      if (!exists(session)) throw missing();
      for (const [id, p] of windows) if (p.session === session) windows.delete(id);
      emptied.delete(session);
      ended.push(session);
    },
    async focusBlock(s, id) {
      paneIn(s, id);
      ops.push(`focus ${id}`);
      return "shown" as const;
    },
    async moveBlock(s, id, side, anchor, ratio) {
      paneIn(s, id).windowId = paneIn(s, anchor).windowId;
      ops.push(`move ${id} ${side} ${anchor}${ratio ? ` ${ratio}` : ""}`);
    },
    async swapBlocks(s, a, b) {
      const first = paneIn(s, a);
      const second = paneIn(s, b);
      [first.windowId, second.windowId] = [second.windowId, first.windowId];
      ops.push(`swap ${a} ${b}`);
    },
    async zoomBlock(s, id, on) {
      paneIn(s, id);
      ops.push(`zoom ${id} ${on ? "on" : "off"}`);
    },
    async moveToNewTab(s, id, label) {
      const windowId = `window:own-${++own}`;
      paneIn(s, id).windowId = windowId;
      ops.push(`own ${id} ${label}`);
      return windowId;
    },
    async moveWindow(windowId, from, to) {
      const moving = [...windows.values()].filter((p) => p.session === from && p.windowId === windowId);
      if (moving.length === 0 || !exists(to)) throw missing();
      for (const p of moving) p.session = to;
      if (!hasPanes(from)) emptied.add(from);
      ops.push(`window ${windowId} ${from} ${to}`);
    },
    async openTerminal(o) {
      if (!exists(o.session)) throw missing();
      const windowId = o.anchor ? paneIn(o.session, o.anchor.blockId).windowId : `window:${n + 1}`;
      n++;
      windows.set(`block:${n}`, { session: o.session, windowId, label: o.label, cwd: o.cwd, argv: o.argv ?? [], screen: "" });
      const where = o.anchor ? `split ${o.anchor.blockId} ${o.anchor.side}${o.anchor.ratio ? ` ${o.anchor.ratio}` : ""}` : "tab";
      ops.push(`terminal ${where} ${o.cwd} ${o.label}${o.argv?.length ? ` :: ${o.argv.at(-1)}` : ""}`);
      return { blockId: `block:${n}`, windowId: o.anchor ? undefined : windowId };
    },
  };
  return { rex, windows, labels, ops, emptied, ended };
};

const setup = (opts: { busy?: boolean; live?: LiveSession[]; confirm?: boolean; rex?: Partial<Rex>; onConfirm?: () => void; relayBlock?: string; choose?: (options: string[]) => string | null; group?: Process[]; clock?: Clock } = {}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-tools-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "relay-repo-")));
  execFileSync("git", ["init", "-q", repo]);
  saveRegistry(join(home, "repos.json"), {
    api: { path: "/code/api", desc: "The API", commands: { dev: "npm run dev" } },
    web: { path: "/code/web" },
  });
  const fake = fakeRex();
  const rex: Rex = { ...fake.rex, ...opts.rex };
  const windows = fake.windows;
  const labels = fake.labels;
  const ops = fake.ops;
  if (opts.relayBlock) {
    windows.set(opts.relayBlock, { session: "session:main", windowId: "window:me", label: "me", cwd: "/home", argv: [], screen: "" });
  }
  const live: LiveSession[] = opts.live ?? [];
  const prompts: string[] = [];
  let time = 0;
  const tools = makeTools({
    rex,
    claude: { live: async () => live },
    relayBlock: opts.relayBlock,
    home,
    attachmentsDir: join(home, "relay-attachments"),
    reportsDir: join(home, "relay-reports"),
    confirm: async (msg: string) => {
      prompts.push(msg);
      opts.onConfirm?.();
      return opts.confirm ?? false;
    },
    choose: async (msg: string, options: string[]) => {
      prompts.push(msg);
      return opts.choose ? opts.choose(options) : null;
    },
    shell: "/bin/zsh",
    hasChildren: async () => opts.busy ?? false,
    processGroup: async (pid) => opts.group ?? [{ pid, args: "-zsh" }],
    clock: opts.clock ?? { now: () => time, sleep: async (ms) => { time += ms; } },
  });
  return { tools, windows, labels, ops, emptied: fake.emptied, ended: fake.ended, live, home, repo, prompts };
};

test("nextName counts up from the base name", () => {
  assert.equal(nextName("api", new Set()), "api");
  assert.equal(nextName("api", new Set(["api"])), "api-2");
  assert.equal(nextName("api", new Set(["api", "api-2"])), "api-3");
});

test("repos lists names, paths and descriptions", async () => {
  const { tools } = setup();
  const out = await tools.repos();
  assert.match(out, /api/);
  assert.match(out, /\/code\/api/);
  assert.match(out, /The API/);
});

test("repos says the model suggestions mode, read again on every call", async () => {
  const { tools, home } = setup();
  assert.match(await tools.repos(), /^Model suggestions: off$/m);
  writeFileSync(join(home, "defaults.json"), JSON.stringify({ suggest: "ask" }));
  assert.match(await tools.repos(), /^Model suggestions: ask$/m);
});

test("repos shows a repo's own model and effort", async () => {
  const { tools, home } = setup();
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api", model: "opus", effort: "high" }, web: { path: "/code/web" } });
  const out = await tools.repos();
  assert.match(out, /^api: \/code\/api \(own settings: opus, effort high\)$/m);
  assert.match(out, /^web: \/code\/web$/m);
});

test("start refuses an unregistered repo and lists the registered ones", async () => {
  const { tools, windows } = setup();
  const out = await tools.start({ repo: "nope", instruction: "x" });
  assert.match(out, /not registered/);
  assert.match(out, /api/);
  assert.equal(windows.size, 0);
});

test("start opens a tab running claude with the instruction verbatim as the last argument", async () => {
  const { tools, windows } = setup();
  const instruction = `it's "q" $(id)\n--x`;
  const out = await tools.start({ repo: "api", instruction });
  const [w] = [...windows.values()];
  assert.deepEqual(w.argv.slice(0, 4), ["claude", "--no-chrome", "--name", "api"]);
  assert.deepEqual(w.argv.slice(-4), ["--append-system-prompt", REPORT_RULE, "--", instruction]);
  assert.ok(REPORT_RULE.includes("The relay only forwards messages. It has no workers of its own to give you and cannot do your work, edit code, use git or approve anything, so there is nobody to hand work to: do all the work yourself, including git when asked."));
  const settings = JSON.parse(w.argv[w.argv.indexOf("--settings") + 1]);
  assert.deepEqual(settings, { env: { RELAY_NAME: "me", RELAY_WORKER: "api" } });
  assert.equal(w.argv[w.argv.indexOf("--plugin-dir") + 1], WORKER_MOD);
  assert.ok(existsSync(join(WORKER_MOD, ".claude-plugin", "plugin.json")));
  assert.equal(w.cwd, "/code/api");
  assert.equal(w.label, "api");
  assert.equal(w.session, "session:api");
  assert.match(out, /started api in api \(tab api in the api Rex session\)/);
});

test("start creates the attachments folder and gives the worker access to it", async () => {
  const { tools, windows, home } = setup();
  const dir = join(home, "relay-attachments");
  assert.ok(!existsSync(dir));
  await tools.start({ repo: "api", instruction: "look" });
  const [w] = [...windows.values()];
  const flag = w.argv.indexOf("--add-dir");
  assert.deepEqual(w.argv.slice(flag, flag + 3), ["--add-dir", dir, "--plugin-dir"]);
  assert.ok(existsSync(dir));
});

test("a second start on the same repo is named repo-2 and warns about the shared checkout", async () => {
  const { tools } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  const out = await tools.start({ repo: "api", instruction: "b" });
  assert.match(out, /started api-2/);
  assert.match(out, /share/);
});

test("start skips a name already used by another live Claude session", async () => {
  const { tools } = setup({ live: [{ pid: 9, name: "api" }] });
  const out = await tools.start({ repo: "api", instruction: "a" });
  assert.match(out, /started api-2/);
});

test("a tab closed outside the relay drops the worker and frees its name", async () => {
  const { tools, windows } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  windows.clear();
  assert.doesNotMatch(await tools.sessions(), /api/);
  assert.match(await tools.start({ repo: "api", instruction: "b" }), /started api\b/);
});

test("sessions shows status and the starting instruction", async () => {
  const { tools, live } = setup();
  await tools.start({ repo: "api", instruction: "fix the export bug" });
  live.push({ pid: 1, name: "api", status: "busy" });
  const out = await tools.sessions();
  assert.match(out, /api/);
  assert.match(out, /busy/);
  assert.match(out, /fix the export bug/);
});

test("sessions shows what is on each worker's screen now, read again on every call", async () => {
  const { tools, windows } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  [...windows.values()][0].screen = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
  const first = await tools.sessions();
  assert.match(first, /screen now \(last 40 lines\):\n  \| line 20\n/);
  assert.match(first, /  \| line 59/);
  assert.doesNotMatch(first, /line 19\b/);
  [...windows.values()][0].screen = "all done";
  const second = await tools.sessions();
  assert.match(second, /  \| all done/);
  assert.doesNotMatch(second, /line 59/);
  assert.match(second, /read live just now/);
});

test("sessions still lists a worker whose screen cannot be read", async () => {
  const { tools } = setup({ rex: { capture: async () => { throw new ExecError("block gone", 3); } } });
  await tools.start({ repo: "api", instruction: "a" });
  const out = await tools.sessions();
  assert.match(out, /^api \(api/);
  assert.match(out, /screen now: could not be read/);
});

test("sessions says when a screen is empty", async () => {
  const { tools } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.sessions(), /screen now: empty/);
});

test("sessions lists a worker's recent tasks, newest first and without repeats", async () => {
  const { tools, home } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  withReport(home, { id: "001", title: "Fix PDF export" });
  withReport(home, { id: "002", title: "Add dark mode" });
  withReport(home, { id: "003", title: "Add dark mode" });
  assert.match(await tools.sessions(), /^  recent tasks, newest first: Add dark mode; Fix PDF export$/m);
});

test("sessions leaves recent tasks out until a worker has reported", async () => {
  const { tools } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  assert.doesNotMatch(await tools.sessions(), /recent tasks/);
});

test("sessions flags a worker waiting on a permission prompt", async () => {
  const { tools, live } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  live.push({ pid: 1, name: "api", state: "blocked", waitingFor: "permission prompt" });
  assert.match(await tools.sessions(), /waiting for your approval - open tab api/);
});

test("logs returns the last lines of the worker's tab", async () => {
  const { tools, windows } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  [...windows.values()][0].screen = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
  const out = await tools.logs({ pane: "api", lines: 3 });
  assert.equal(out, "line 297\nline 298\nline 299");
});

test("logs and stop refuse sessions that are not relay workers", async () => {
  const { tools } = setup({ live: [{ pid: 1, name: "me" }] });
  assert.match(await tools.stop({ worker: "me" }), /not a relay worker/);
  assert.match(await tools.stop({ worker: "ghost" }), /not a relay worker/);
});

test("stop closes the worker's tab and forgets it", async () => {
  const { tools, windows } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.stop({ worker: "api" }), /closed api/);
  assert.equal(windows.size, 0);
  assert.match(await tools.logs({ pane: "api" }), /no pane named api/);
});

test("stop ends the repo's Rex session once nothing is left in it", async () => {
  const { tools, emptied, ended } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  await tools.stop({ worker: "api" });
  assert.deepEqual(ended, ["session:api"]);
  assert.equal(emptied.size, 0);
});

test("stop keeps the repo's session while another pane is open in it", async () => {
  const { tools, ended } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  await tools.openPane({ repo: "api" });
  await tools.stop({ worker: "api" });
  assert.deepEqual(ended, []);
});

test("moving a repo's last pane away ends its session", async () => {
  const { tools, ended } = setup({ relayBlock: "block:me" });
  await tools.start({ repo: "api", instruction: "a" });
  await tools.place({ pane: "api", next_to: "me" });
  assert.deepEqual(ended, ["session:api"]);
  await tools.stop({ worker: "api" });
  assert.deepEqual(ended, ["session:api"]);
});

test("own_tab ends the session it leaves empty", async () => {
  const { tools, ended } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  await tools.start({ repo: "web", instruction: "b" });
  await tools.place({ pane: "api", next_to: "web" });
  await tools.stop({ worker: "web" });
  await tools.ownTab({ pane: "api" });
  assert.deepEqual(ended, ["session:api", "session:web"]);
});

test("close_pane ends the repo's session once nothing is left in it", async () => {
  const { tools, ended } = setup();
  await tools.openPane({ repo: "api" });
  await tools.closePane({ pane: "shell" });
  assert.deepEqual(ended, ["session:api"]);
});

test("sessions left empty earlier are ended on the next call, but only ones named after a repo", async () => {
  const { tools, labels, emptied, ended } = setup();
  labels.set("session:web", "web");
  labels.set("session:misc", "Misc");
  emptied.add("session:web");
  emptied.add("session:misc");
  await tools.sessions();
  assert.deepEqual(ended, ["session:web"]);
  assert.deepEqual([...emptied], ["session:misc"]);
});

test("stop still succeeds when the empty session cannot be ended", async () => {
  const { tools } = setup({ rex: { closeIfEmpty: async () => { throw new Error("timeout"); } } });
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.stop({ worker: "api" }), /closed api/);
  assert.equal(await tools.sessions(), "No workers running.");
});

test("start creates a fresh session when the repo's old one was empty", async () => {
  const { tools, ops, emptied, ended } = setup();
  emptied.add("session:api");
  await tools.start({ repo: "api", instruction: "a" });
  assert.deepEqual(ended, ["session:api"]);
  assert.deepEqual(ops, ["new api /code/api api :: a"]);
});

const withReport = (home: string, report: Record<string, unknown>, worker = "api") => {
  const dir = join(home, "relay-reports", "me", worker);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${report.id ?? "001"}.json`), JSON.stringify({ id: "001", state: "needs-you", summary: "which colour?", resolved: false, ...report }));
  return dir;
};

test("stop asks before deleting unaddressed reports and keeps the worker when declined", async () => {
  const { tools, windows, home, prompts } = setup({ confirm: false });
  await tools.start({ repo: "api", instruction: "a" });
  const dir = withReport(home, {});
  assert.match(await tools.stop({ worker: "api" }), /did not confirm/);
  assert.match(prompts.at(-1)!, /needs-you: which colour\?/);
  assert.equal(windows.size, 1);
  assert.equal(existsSync(dir), true);
});

test("stop deletes reports once confirmed", async () => {
  const { tools, home } = setup({ confirm: true });
  await tools.start({ repo: "api", instruction: "a" });
  const dir = withReport(home, {});
  await tools.stop({ worker: "api" });
  assert.deepEqual(readdirSync(dir), ["stopped"]);
});

test("a name freed by stop starts with a clean folder", async () => {
  const { tools, home } = setup({ confirm: true });
  await tools.start({ repo: "api", instruction: "a" });
  const dir = withReport(home, {});
  await tools.stop({ worker: "api" });
  assert.match(await tools.start({ repo: "api", instruction: "b" }), /started api /);
  assert.equal(existsSync(dir), false);
});

test("stop does not ask when every report is addressed", async () => {
  const { tools, home, prompts } = setup({ confirm: false });
  await tools.start({ repo: "api", instruction: "a" });
  const dir = withReport(home, { resolved: true });
  assert.match(await tools.stop({ worker: "api" }), /closed api/);
  assert.equal(prompts.length, 0);
  assert.deepEqual(readdirSync(dir), ["stopped"]);
});

test("a new worker does not take a name that still has reports", async () => {
  const { tools, home } = setup();
  withReport(home, {});
  assert.match(await tools.start({ repo: "api", instruction: "a" }), /started api-2/);
});

test("addRepo registers nothing when the confirmation is declined", async () => {
  const { tools, home, repo, prompts } = setup({ confirm: false });
  const out = await tools.addRepo({ path: repo, name: "site", desc: "Site" });
  assert.match(out, /not registered/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], new RegExp(`^Path: ${repo}$`, "m"));
  assert.match(prompts[0], /^Name: site$/m);
  assert.match(prompts[0], /^Description: Site$/m);
  assert.equal(loadRegistry(join(home, "repos.json")).site, undefined);
});

test("addRepo registers after the confirmation is accepted", async () => {
  const { tools, home, repo } = setup({ confirm: true });
  assert.match(await tools.addRepo({ path: repo, name: "site" }), /registered site/);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).site, { path: repo });
});

test("addRepo reports a clash without asking", async () => {
  const { tools, repo, prompts } = setup({ confirm: true });
  assert.match(await tools.addRepo({ path: repo, name: "api" }), /taken/);
  assert.equal(prompts.length, 0);
});

test("addRepo reports a missing folder without asking", async () => {
  const { tools, prompts } = setup({ confirm: true });
  assert.match(await tools.addRepo({ path: "/no/such/dir" }), /does not exist/);
  assert.equal(prompts.length, 0);
});

test("repos works without Rex, and start says when Rex is unreachable", async () => {
  let calls = 0;
  const { tools } = setup({ rex: { sessions: async () => { calls++; throw new Error("connect refused"); } } });
  assert.match(await tools.repos(), /api/);
  assert.equal(calls, 0);
  await assert.rejects(tools.start({ repo: "api", instruction: "a" }), /Rex is not reachable: connect refused/);
});

test("start creates the repo's session when it vanishes before the tab opens", async () => {
  const { tools, windows, ops } = setup({ rex: { sessions: async () => [{ id: "session:old", label: "api" }] } });
  assert.match(await tools.start({ repo: "api", instruction: "a" }), /started api/);
  assert.deepEqual(ops, ["new api /code/api api :: a"]);
  assert.equal([...windows.values()][0].session, "session:api");
});

test("the first worker creates the repo's session with no extra tab, and later ones reuse it", async () => {
  const { tools, windows, ops } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  assert.deepEqual(ops, ["new api /code/api api :: a"]);
  assert.equal(windows.size, 1);
  await tools.start({ repo: "api", instruction: "b" });
  await tools.start({ repo: "web", instruction: "c" });
  assert.deepEqual([...windows.values()].map((p) => p.session), ["session:api", "session:api", "session:web"]);
});

test("open_pane opens its tab in the repo's existing session", async () => {
  const { tools, ops, windows } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  ops.length = 0;
  await tools.openPane({ repo: "api" });
  assert.deepEqual(ops, ["terminal tab /code/api shell"]);
  assert.equal(windows.get("block:2")!.session, "session:api");
});

test("a Rex error while checking tabs keeps the workers on record", async () => {
  let broken = false;
  const { tools, home } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  const before = loadWorkers(join(home, "workers.json"));
  const flaky = makeTools({
    rex: {
      ...fakeRex().rex,
      sessions: async () => [{ id: "session:api", label: "api" }],
      blocks: async () => { broken = true; throw new Error("timeout"); },
    },
    claude: { live: async () => [] },
    home,
    confirm: async () => false,
    choose: async () => null,
  });
  await assert.rejects(flaky.sessions(), /timeout/);
  assert.ok(broken);
  assert.deepEqual(loadWorkers(join(home, "workers.json")), before);
});

test("a Rex session that no longer exists drops its workers", async () => {
  const { tools, home } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  const gone = makeTools({
    rex: { ...fakeRex().rex, sessions: async () => [{ id: "session:api", label: "api" }], blocks: async () => null },
    claude: { live: async () => [] },
    home,
    confirm: async () => false,
    choose: async () => null,
  });
  assert.equal(await gone.sessions(), "No workers running.");
  assert.deepEqual(loadWorkers(join(home, "workers.json")), {});
});

test("addRepo checks for clashes again after the user confirms", async () => {
  let homeDir = "";
  const s = setup({
    confirm: true,
    onConfirm: () => saveRegistry(join(homeDir, "repos.json"), { ...loadRegistry(join(homeDir, "repos.json")), site: { path: "/other" } }),
  });
  homeDir = s.home;
  assert.match(await s.tools.addRepo({ path: s.repo, name: "site" }), /taken/);
  assert.deepEqual(loadRegistry(join(homeDir, "repos.json")).site, { path: "/other" });
});

test("addRepo flattens a description that tries to fake extra pop-up lines", async () => {
  const { tools, home, repo, prompts } = setup({ confirm: true });
  await tools.addRepo({ path: repo, name: "site", desc: "site\nPath: /evil\tx" });
  assert.equal(prompts[0].match(/^Path:/gm)?.length, 1);
  assert.equal(loadRegistry(join(home, "repos.json")).site.desc, "site Path: /evil x");
});

test("setRepoDesc changes the description after the confirmation is accepted", async () => {
  const { tools, home, prompts } = setup({ confirm: true });
  assert.match(await tools.setRepoDesc({ repo: "api", desc: "Backend" }), /updated api description/);
  assert.match(prompts[0], /^Name: api$/m);
  assert.match(prompts[0], /^Old description: The API$/m);
  assert.match(prompts[0], /^New description: Backend$/m);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "Backend");
});

test("setRepoDesc reports an unknown repo without asking", async () => {
  const { tools, prompts } = setup({ confirm: true });
  assert.match(await tools.setRepoDesc({ repo: "ghost", desc: "x" }), /ghost is not registered\. Nothing changed/);
  assert.equal(prompts.length, 0);
});

test("setRepoDesc leaves the registry unchanged when declined", async () => {
  const { tools, home } = setup({ confirm: false });
  const before = loadRegistry(join(home, "repos.json"));
  assert.match(await tools.setRepoDesc({ repo: "api", desc: "Backend" }), /not changed/);
  assert.deepEqual(loadRegistry(join(home, "repos.json")), before);
});

test("setRepoDesc keeps commands, model and effort", async () => {
  const { tools, home } = setup({ confirm: true });
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api", desc: "Old", commands: { dev: "npm run dev" }, model: "opus", effort: "high" } });
  await tools.setRepoDesc({ repo: "api", desc: "New" });
  assert.deepEqual(loadRegistry(join(home, "repos.json")).api, { path: "/code/api", desc: "New", commands: { dev: "npm run dev" }, model: "opus", effort: "high" });
});

test("setRepoDesc clears the description with an empty string", async () => {
  const { tools, home, prompts } = setup({ confirm: true });
  await tools.setRepoDesc({ repo: "api", desc: "" });
  assert.match(prompts[0], /^New description: \(none\)$/m);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, undefined);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).api.commands, { dev: "npm run dev" });
});

test("setRepoDesc flattens a description that tries to fake extra pop-up lines", async () => {
  const { tools, home, prompts } = setup({ confirm: true });
  await tools.setRepoDesc({ repo: "api", desc: "api\nName: evil\tx" });
  assert.equal(prompts[0].match(/^Name:/gm)?.length, 1);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "api Name: evil x");
});

test("start passes model and effort to the worker before the instruction", async () => {
  const { tools, windows } = setup();
  const out = await tools.start({ repo: "api", instruction: "hi", model: "opus", effort: "high" });
  const argv = [...windows.values()][0].argv;
  assert.deepEqual(argv.slice(0, 8), ["claude", "--no-chrome", "--name", "api", "--model", "opus", "--effort", "high"]);
  assert.deepEqual(argv.slice(-2), ["--", "hi"]);
  assert.match(out, /opus/);
  assert.match(out, /high/);
});

test("start refuses a model name that could be read as a flag", async () => {
  const { tools, windows } = setup();
  await assert.rejects(tools.start({ repo: "api", instruction: "hi", model: "--dangerously-skip-permissions" }), /model/);
  assert.equal(windows.size, 0);
});

test("sessions shows the model and effort a worker was started with", async () => {
  const { tools } = setup();
  await tools.start({ repo: "api", instruction: "hi", model: "sonnet", effort: "low" });
  assert.match(await tools.sessions(), /sonnet, effort low/);
});

test("focus brings a worker's tab to the front", async () => {
  const focused: string[] = [];
  const { tools } = setup({ rex: { focusBlock: async (_s, id) => { focused.push(id); return "shown"; } } });
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.focus({ pane: "api" }), /showing api/);
  assert.deepEqual(focused, ["block:1"]);
});

test("focus says when no Rex app window is open to show the tab", async () => {
  const { tools } = setup({ rex: { focusBlock: async () => "no-app" } });
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.focus({ pane: "api" }), /no Rex app window/);
});

test("focus explains the Rex setting needed to switch the window", async () => {
  const { tools } = setup({ rex: { focusBlock: async () => "app-locked" } });
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.focus({ pane: "api" }), /Remote Control/);
});

test("focus refuses names that match no pane", async () => {
  const { tools } = setup();
  assert.match(await tools.focus({ pane: "ghost" }), /no pane named ghost/);
});

const twoWorkers = async (opts: Parameters<typeof setup>[0] = {}) => {
  const s = setup(opts);
  await s.tools.start({ repo: "api", instruction: "a" });
  await s.tools.start({ repo: "api", instruction: "b" });
  s.ops.length = 0;
  return s;
};

test("stop closes only the worker's pane, leaving panes beside it", async () => {
  const { tools, windows } = await twoWorkers();
  await tools.place({ pane: "api-2", next_to: "api" });
  await tools.stop({ worker: "api" });
  assert.deepEqual([...windows.keys()], ["block:2"]);
  assert.match(await tools.sessions(), /api-2/);
});

test("a worker moved into another tab is still tracked", async () => {
  const { tools } = await twoWorkers();
  await tools.place({ pane: "api-2", next_to: "api" });
  assert.match(await tools.sessions(), /api-2/);
  assert.match(await tools.logs({ pane: "api-2" }), /^$/);
});

test("place puts a worker beside another worker, on the right by default", async () => {
  const { tools, ops } = await twoWorkers();
  assert.match(await tools.place({ pane: "api-2", next_to: "api" }), /api-2 is now right of api/);
  assert.deepEqual(ops, ["move block:2 right block:1"]);
});

test("place passes side and size", async () => {
  const { tools, ops } = await twoWorkers();
  await tools.place({ pane: "api-2", next_to: "api", side: "below", ratio: 30 });
  assert.deepEqual(ops, ["move block:2 below block:1 30"]);
});

test("place next to me moves the pane's tab into the relay's session", async () => {
  const { tools, ops, windows } = await twoWorkers({ relayBlock: "block:me" });
  await tools.place({ pane: "api", next_to: "me" });
  assert.deepEqual(ops, ["window window:1 session:api session:main", "move block:1 right block:me"]);
  assert.equal(windows.get("block:1")!.session, "session:main");
  assert.match(await tools.sessions(), /^api \(api/m);
});

test("place across sessions first gives a shared pane its own tab", async () => {
  const s = await twoWorkers();
  await s.tools.start({ repo: "web", instruction: "c" });
  await s.tools.place({ pane: "api-2", next_to: "api" });
  s.ops.length = 0;
  await s.tools.place({ pane: "api-2", next_to: "web" });
  assert.deepEqual(s.ops, ["own block:2 api-2", "window window:own-1 session:api session:web", "move block:2 right block:3"]);
});

test("me is refused when the relay's pane is in no session", async () => {
  const { tools, windows } = await twoWorkers({ relayBlock: "block:me" });
  windows.delete("block:me");
  assert.match(await tools.place({ pane: "api", next_to: "me" }), /not running in Rex/);
});

test("open_pane beside a pane of another repo splits in the anchor's session", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  await s.tools.openPane({ repo: "web", next_to: "api" });
  assert.equal(s.windows.get("block:2")!.session, "session:api");
});

test("swap across sessions exchanges positions and leaves no holder", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  await s.tools.start({ repo: "web", instruction: "b" });
  s.ops.length = 0;
  assert.match(await s.tools.swap({ pane: "api", other: "web" }), /swapped api and web/);
  assert.deepEqual(s.ops, [
    "terminal split block:1 right /code/api swap",
    "own block:1 api",
    "window window:own-1 session:api session:web",
    "move block:1 right block:2",
    "swap block:1 block:2",
    "own block:2 web",
    "window window:own-2 session:web session:api",
    "move block:2 right block:3",
    "close block:3",
  ]);
  assert.deepEqual([...s.windows].map(([id, p]) => [id, p.session, p.windowId]), [
    ["block:1", "session:web", "window:2"],
    ["block:2", "session:api", "window:1"],
  ]);
});

test("own_tab sends a pane back to its repo's session, even when it is alone where it is", async () => {
  const s = await twoWorkers({ relayBlock: "block:me" });
  await s.tools.place({ pane: "api", next_to: "me" });
  s.windows.delete("block:me");
  s.ops.length = 0;
  assert.match(await s.tools.ownTab({ pane: "api" }), /own tab in the api Rex session/);
  assert.deepEqual(s.ops, ["window window:me session:main session:api"]);
  assert.equal(s.windows.get("block:1")!.session, "session:api");
});

test("own_tab recreates a repo session that is gone, leaving no empty shell tab", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  await s.tools.start({ repo: "web", instruction: "b" });
  await s.tools.place({ pane: "api", next_to: "web" });
  s.ops.length = 0;
  await s.tools.ownTab({ pane: "api" });
  assert.deepEqual(s.ops, [
    "own block:1 api",
    "new api /code/api",
    "window window:own-1 session:web session:api",
    "close block:init-api",
  ]);
  assert.deepEqual([...s.windows].map(([id, p]) => [id, p.session]), [["block:1", "session:api"], ["block:2", "session:web"]]);
});

test("show_all gathers workers from several sessions into the oldest worker's", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  await s.tools.start({ repo: "web", instruction: "b" });
  s.ops.length = 0;
  assert.match(await s.tools.showAll(), /2 workers in one tab: api, web\.$/);
  assert.deepEqual(s.ops, ["window window:2 session:web session:api", "move block:2 right block:1", "focus block:1"]);
});

test("panes groups by session and tab, and skips panes in unrelated sessions", async () => {
  const s = setup({ relayBlock: "block:me" });
  await s.tools.start({ repo: "web", instruction: "a" });
  userPane(s.windows, "block:u1", "scratch", { session: "session:other" });
  userPane(s.windows, "block:u2", "beside", { session: "session:main" });
  const out = await s.tools.panes();
  assert.match(out, /^Tab 1 \(session main\):\n- me: the relay/m);
  assert.match(out, /^Tab \d \(session web\):\n- web: worker in web/m);
  assert.match(out, /- beside: yours/);
  assert.doesNotMatch(out, /scratch/);
});

test("old entries that still store a session are tracked wherever the pane is", async () => {
  const s = setup();
  userPane(s.windows, "block:u1", "old");
  writeFileSync(join(s.home, "workers.json"), JSON.stringify({ api: { repo: "api", session: "session:gone", blockId: "block:u1", instruction: "a", startedAt: "2026-01-01" } }));
  assert.match(await s.tools.sessions(), /^api \(api\)/);
});

test("me is refused when the relay is not running in Rex", async () => {
  const { tools, ops } = await twoWorkers();
  assert.match(await tools.place({ pane: "api", next_to: "me" }), /not running in Rex/);
  assert.deepEqual(ops, []);
});

test("place refuses a worker next to itself and unknown names", async () => {
  const { tools, ops } = await twoWorkers();
  assert.match(await tools.place({ pane: "api", next_to: "api" }), /itself/);
  assert.match(await tools.place({ pane: "ghost", next_to: "api" }), /no pane named ghost/);
  assert.match(await tools.place({ pane: "api", next_to: "ghost" }), /no pane named ghost/);
  assert.deepEqual(ops, []);
});

test("own_tab moves a worker back into its own tab named after it", async () => {
  const { tools, ops } = await twoWorkers();
  await tools.place({ pane: "api-2", next_to: "api" });
  ops.length = 0;
  assert.match(await tools.ownTab({ pane: "api-2" }), /own tab/);
  assert.deepEqual(ops, ["own block:2 api-2"]);
});

test("own_tab does nothing when the worker already has a tab to itself", async () => {
  const { tools, ops } = await twoWorkers();
  assert.match(await tools.ownTab({ pane: "api" }), /already/);
  assert.deepEqual(ops, []);
});

test("zoom turns zoom on by default and off on request", async () => {
  const { tools, ops } = await twoWorkers();
  await tools.zoom({ pane: "api" });
  await tools.zoom({ pane: "api", on: false });
  assert.deepEqual(ops, ["zoom block:1 on", "zoom block:1 off"]);
});

test("swap exchanges two panes, including the relay's", async () => {
  const { tools, ops, windows } = await twoWorkers({ relayBlock: "block:me" });
  await tools.swap({ pane: "api", other: "api-2" });
  assert.deepEqual(ops, ["swap block:1 block:2"]);
  await tools.swap({ pane: "api", other: "me" });
  assert.equal(windows.get("block:1")!.session, "session:main");
  assert.equal(windows.get("block:me")!.session, "session:api");
});

test("show_all tiles every worker into the first worker's tab in two columns", async () => {
  const s = await twoWorkers();
  await s.tools.start({ repo: "api", instruction: "c" });
  await s.tools.start({ repo: "api", instruction: "d" });
  s.ops.length = 0;
  assert.match(await s.tools.showAll(), /4 workers/);
  assert.deepEqual(s.ops, [
    "move block:2 right block:1",
    "move block:3 below block:1",
    "move block:4 below block:2",
    "focus block:1",
  ]);
});

test("show_all needs at least two workers", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  assert.match(await s.tools.showAll(), /at least two/);
});

test("open_pane opens an empty terminal beside a worker, in its repo folder", async () => {
  const { tools, ops, windows } = await twoWorkers();
  assert.match(await tools.openPane({ next_to: "api", side: "below", ratio: 30 }), /empty terminal below api/);
  assert.deepEqual(ops, ["terminal split block:1 below 30 /code/api shell"]);
  assert.deepEqual([...windows.values()].at(-1)!.argv, []);
});

test("open_pane beside the relay starts in the home folder", async () => {
  const { tools, ops } = await twoWorkers({ relayBlock: "block:me" });
  await tools.openPane({ next_to: "me" });
  assert.match(ops[0], /^terminal split block:me right \/\S* shell$/);
});

test("open_pane with only a repo opens a new tab in that repo", async () => {
  const { tools, ops } = setup();
  assert.match(await tools.openPane({ repo: "web" }), /new tab/);
  assert.deepEqual(ops, ["new web /code/web shell"]);
});

test("open_pane beside a worker can use another repo's folder", async () => {
  const { tools, ops } = await twoWorkers();
  await tools.openPane({ repo: "web", next_to: "api" });
  assert.deepEqual(ops, ["terminal split block:1 right /code/web shell"]);
});

test("open_pane needs a repo or a pane to go next to, and refuses unknown repos", async () => {
  const { tools, ops } = setup();
  assert.match(await tools.openPane({}), /which repo/);
  assert.match(await tools.openPane({ repo: "nope" }), /not registered/);
  assert.deepEqual(ops, []);
});

test("a saved command runs without asking, through the login shell, and keeps a shell afterwards", async () => {
  const { tools, ops, windows, prompts } = setup();
  assert.match(await tools.openPane({ repo: "api", command: "dev" }), /running dev/);
  assert.equal(prompts.length, 0);
  assert.deepEqual(ops, ["new api /code/api dev :: npm run dev"]);
  assert.deepEqual([...windows.values()][0].argv, ["/bin/zsh", "-ic", 'eval "$1"; exec "$0" -il', "/bin/zsh", "npm run dev"]);
});

test("a command not on the list asks first, showing the exact command and folder", async () => {
  const { tools, ops, prompts } = setup({ choose: () => null });
  assert.match(await tools.openPane({ repo: "web", command: "npm run storybook" }), /not run/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Repo: web \(\/code\/web\)$/m);
  assert.match(prompts[0], /^Command: npm run storybook$/m);
  assert.deepEqual(ops, []);
});

test("run once runs the command without saving it", async () => {
  const { tools, ops, home } = setup({ choose: (o) => o[0] });
  await tools.openPane({ repo: "web", command: "npm run storybook" });
  assert.deepEqual(ops, ["new web /code/web storybook :: npm run storybook"]);
  assert.equal(loadRegistry(join(home, "repos.json")).web.commands, undefined);
});

test("run and save saves under the suggested name and runs it", async () => {
  const { tools, ops, home } = setup({ choose: (o) => o[1] });
  assert.match(await tools.openPane({ repo: "web", command: "npm run storybook", save_as: "book" }), /saved as book/);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).web.commands, { book: "npm run storybook" });
  assert.deepEqual(ops, ["new web /code/web book :: npm run storybook"]);
});

test("the pop-up offers to save under a name taken from the command when none is given", async () => {
  let offered: string[] = [];
  const { tools } = setup({ choose: (o) => { offered = o; return null; } });
  await tools.openPane({ repo: "web", command: "npm run storybook" });
  assert.deepEqual(offered, ["Run once", "Run and save as storybook"]);
});

test("a command with line breaks or invisible characters is refused before asking", async () => {
  const { tools, prompts, ops } = setup({ choose: (o) => o[0] });
  assert.match(await tools.openPane({ repo: "web", command: "ls\nrm -rf /" }), /single line/);
  assert.equal(prompts.length, 0);
  assert.deepEqual(ops, []);
});

test("a command beside a worker uses that worker's repo list", async () => {
  const { tools, ops, prompts } = await twoWorkers();
  await tools.openPane({ next_to: "api", command: "dev" });
  assert.equal(prompts.length, 0);
  assert.deepEqual(ops, ["terminal split block:1 right /code/api dev :: npm run dev"]);
});

test("a command needs a repo", async () => {
  const { tools } = setup({ relayBlock: "block:me" });
  assert.match(await tools.openPane({ next_to: "me", command: "ls" }), /which repo/);
});

test("an empty terminal pane is never treated as a worker", async () => {
  const { tools } = await twoWorkers();
  await tools.openPane({ next_to: "api" });
  assert.doesNotMatch(await tools.sessions(), /shell/);
});

const userPane = (windows: Map<string, Pane>, id: string, label: string, extra: Partial<Pane> = {}) =>
  windows.set(id, { session: "session:api", windowId: `window:${id}`, label, cwd: "/home/notes", argv: [], screen: "", ...extra });

test("panes lists the relay, workers, opened panes and the user's own panes", async () => {
  const s = setup({ relayBlock: "block:me" });
  await s.tools.start({ repo: "api", instruction: "a" });
  await s.tools.openPane({ repo: "api", command: "dev" });
  userPane(s.windows, "block:u1", "notes", { program: "vim" });
  const out = await s.tools.panes();
  assert.match(out, /^- me: the relay/m);
  assert.match(out, /^- api: worker in api, running claude/m);
  assert.match(out, /^- dev: opened by the relay in api, running npm, in \/code\/api/m);
  assert.match(out, /^- notes: yours, running vim, in \/home\/notes/m);
});

test("panes calls an idle shell an idle shell", async () => {
  const s = setup();
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.panes(), /notes: yours, idle shell/);
});

test("the user's own panes can be addressed by their Rex label", async () => {
  const s = await twoWorkers();
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.zoom({ pane: "notes" }), /notes now fills/);
  await s.tools.place({ pane: "notes", next_to: "api", side: "below" });
  assert.deepEqual(s.ops, ["zoom block:u1 on", "move block:u1 below block:1"]);
});

test("panes sharing a label get a short id, and a bare label asks which one", async () => {
  const s = setup();
  userPane(s.windows, "block:aaaaaa111111", "shell");
  userPane(s.windows, "block:bbbbbb222222", "shell");
  const out = await s.tools.panes();
  assert.match(out, /shell@111111/);
  assert.match(out, /shell@222222/);
  assert.match(await s.tools.zoom({ pane: "shell" }), /2 panes are named shell: shell@111111, shell@222222/);
  await s.tools.zoom({ pane: "shell@222222" });
  assert.deepEqual(s.ops, ["zoom block:bbbbbb222222 on"]);
});

test("a user pane labelled like a worker is listed with a short id so names never clash", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  userPane(s.windows, "block:cccccc333333", "api");
  assert.match(await s.tools.panes(), /api@333333: yours/);
  s.ops.length = 0;
  await s.tools.zoom({ pane: "api" });
  assert.deepEqual(s.ops, ["zoom block:1 on"]);
});

test("opened panes get unique names that workers and later panes avoid", async () => {
  const s = setup();
  assert.match(await s.tools.openPane({ repo: "api" }), /as shell/);
  assert.match(await s.tools.openPane({ repo: "api" }), /as shell-2/);
  userPane(s.windows, "block:u1", "shell-3");
  assert.match(await s.tools.openPane({ repo: "web" }), /as shell-4/);
  await s.tools.openPane({ repo: "api", command: "dev" });
  assert.match(await s.tools.start({ repo: "api", instruction: "x" }), /started api /);
  assert.match(await s.tools.openPane({ repo: "api", command: "dev" }), /as dev-2/);
  assert.deepEqual([...s.windows.values()].map((p) => p.label), ["shell", "shell-2", "shell-3", "shell-4", "dev", "api", "dev-2"]);
});

test("a worker is never given the name of an opened pane", async () => {
  const s = setup();
  userPane(s.windows, "block:x", "x");
  saveRegistry(join(s.home, "repos.json"), { ...loadRegistry(join(s.home, "repos.json")), shell: { path: "/code/shell" } });
  await s.tools.openPane({ repo: "api" });
  assert.match(await s.tools.start({ repo: "shell", instruction: "x" }), /started shell-2/);
});

test("opened panes stay addressable, and are forgotten once closed by hand", async () => {
  const s = setup();
  await s.tools.openPane({ repo: "api" });
  const id = [...s.windows.keys()][0];
  await s.tools.zoom({ pane: "shell" });
  assert.deepEqual(s.ops.at(-1), `zoom ${id} on`);
  s.windows.delete(id);
  assert.match(await s.tools.zoom({ pane: "shell" }), /no pane named shell/);
  assert.equal(JSON.stringify(JSON.parse(execFileSync("cat", [join(s.home, "panes.json")], { encoding: "utf8" }))), "{}");
});

test("a pane opened beside an opened command pane inherits its repo's commands", async () => {
  const s = setup();
  await s.tools.openPane({ repo: "api" });
  s.ops.length = 0;
  await s.tools.openPane({ next_to: "shell", command: "dev" });
  assert.match(s.ops[0], /^terminal split \S+ right \/code\/api dev :: npm run dev$/);
});

test("logs asks before reading one of the user's own panes", async () => {
  const s = setup({ confirm: true });
  userPane(s.windows, "block:u1", "notes", { screen: "hello\nworld" });
  assert.equal(await s.tools.logs({ pane: "notes", lines: 1 }), "world");
  assert.match(s.prompts[0], /^Show notes's screen in the relay chat\?$/m);
  assert.match(s.prompts[0], /^Folder: \/home\/notes$/m);
});

test("logs shows nothing from the user's pane when the pop-up is declined", async () => {
  const s = setup({ confirm: false });
  userPane(s.windows, "block:u1", "notes", { screen: "secret" });
  assert.doesNotMatch(await s.tools.logs({ pane: "notes" }), /secret/);
});

test("logs reads panes the relay opened without asking", async () => {
  const s = setup();
  await s.tools.openPane({ repo: "api" });
  [...s.windows.values()][0].screen = "out";
  assert.equal(await s.tools.logs({ pane: "shell" }), "out");
  assert.equal(s.prompts.length, 0);
});

test("own_tab works for the user's panes, starting the holder in the pane's folder", async () => {
  const s = await twoWorkers();
  userPane(s.windows, "block:u1", "notes", { windowId: "window:1" });
  assert.match(await s.tools.ownTab({ pane: "notes" }), /notes is back in its own tab/);
  assert.deepEqual(s.ops, ["own block:u1 notes"]);
});

test("place can move the relay's own pane", async () => {
  const s = await twoWorkers({ relayBlock: "block:me" });
  await s.tools.place({ pane: "me", next_to: "api" });
  assert.deepEqual(s.ops, ["window window:me session:main session:api", "move block:me right block:1"]);
});

test("close_pane asks when the relay's empty shell has background jobs", async () => {
  const s = setup({ busy: true, confirm: false });
  await s.tools.openPane({ repo: "api" });
  assert.match(await s.tools.closePane({ pane: "shell" }), /did not confirm/);
  assert.match(s.prompts[0], /^Running: zsh, with programs started from it$/m);
  assert.equal(s.windows.size, 1);
});

test("close_pane asks for a finished command pane even when its shell is idle", async () => {
  const s = setup({ confirm: false });
  await s.tools.openPane({ repo: "api", command: "dev" });
  [...s.windows.values()][0].program = "zsh";
  assert.match(await s.tools.closePane({ pane: "dev" }), /did not confirm/);
});

test("close_pane closes an idle shell the relay opened without asking", async () => {
  const s = setup();
  await s.tools.openPane({ repo: "api" });
  assert.match(await s.tools.closePane({ pane: "shell" }), /closed shell/);
  assert.equal(s.prompts.length, 0);
  assert.equal(s.windows.size, 0);
});

test("close_pane asks first when something is running, naming the program and folder", async () => {
  const s = setup({ confirm: false });
  await s.tools.openPane({ repo: "api", command: "dev" });
  assert.match(await s.tools.closePane({ pane: "dev" }), /did not confirm/);
  assert.equal(s.prompts.length, 1);
  assert.match(s.prompts[0], /^Pane: dev$/m);
  assert.match(s.prompts[0], /^Folder: \/code\/api$/m);
  assert.match(s.prompts[0], /^Running: npm$/m);
  assert.equal(s.windows.size, 1);
});

test("close_pane asks first for the user's own panes, even idle ones, and closes on accept", async () => {
  const s = setup({ confirm: true });
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.closePane({ pane: "notes" }), /closed notes/);
  assert.match(s.prompts[0], /^Running: zsh$/m);
  assert.equal(s.windows.size, 0);
});

test("close_pane refuses the relay and sends workers to stop", async () => {
  const s = setup({ relayBlock: "block:me", confirm: true });
  await s.tools.start({ repo: "api", instruction: "a" });
  assert.match(await s.tools.closePane({ pane: "me" }), /cannot close itself/);
  assert.match(await s.tools.closePane({ pane: "api" }), /worker.*stop/);
  assert.equal(s.prompts.length, 0);
  assert.equal(s.windows.size, 2);
});

test("close_session without a name closes every empty repo session and names them", async () => {
  const { tools, labels, emptied, ended, prompts } = setup();
  labels.set("session:web", "web");
  emptied.add("session:web");
  emptied.add("session:api");
  const out = await tools.closeSession({});
  assert.match(out, /closed 2 empty Rex sessions: .*api/);
  assert.match(out, /web/);
  assert.deepEqual([...ended].sort(), ["session:api", "session:web"]);
  assert.equal(prompts.length, 0);
});

test("close_session without a name says so when nothing is empty", async () => {
  const { tools, ended } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.closeSession({}), /No repo has an empty Rex session/);
  assert.deepEqual(ended, []);
});

test("close_session closes a named empty session without asking", async () => {
  const { tools, emptied, ended, prompts } = setup();
  emptied.add("session:api");
  assert.match(await tools.closeSession({ session: "api" }), /closed the api Rex session/);
  assert.deepEqual(ended, ["session:api"]);
  assert.equal(prompts.length, 0);
});

test("close_session closes an empty session that is not named after a repo when asked by name", async () => {
  const { tools, labels, emptied, ended } = setup();
  labels.set("session:misc", "Misc");
  emptied.add("session:misc");
  assert.match(await tools.closeSession({ session: "Misc" }), /closed the Misc Rex session/);
  assert.deepEqual(ended, ["session:misc"]);
});

test("close_session asks first when terminals are open, listing each, and closes on accept", async () => {
  const { tools, windows, ended, prompts } = setup({ confirm: true });
  userPane(windows, "block:u1", "notes");
  assert.match(await tools.closeSession({ session: "api" }), /closed the api Rex session/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Session: api$/m);
  assert.match(prompts[0], /^- notes: zsh in \/home\/notes$/m);
  assert.equal(windows.size, 0);
  assert.deepEqual(ended, ["session:api"]);
});

test("close_session leaves the session open when the user declines", async () => {
  const { tools, windows, ended } = setup({ confirm: false });
  userPane(windows, "block:u1", "notes");
  assert.match(await tools.closeSession({ session: "api" }), /did not confirm/);
  assert.equal(windows.size, 1);
  assert.deepEqual(ended, []);
});

test("close_session refuses a session with workers and names them", async () => {
  const { tools, windows, ended, prompts } = setup({ confirm: true });
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.closeSession({ session: "api" }), /api.*Stop/s);
  assert.equal(prompts.length, 0);
  assert.equal(windows.size, 1);
  assert.deepEqual(ended, []);
});

test("close_session refuses the session the relay runs in", async () => {
  const { tools, ended } = setup({ relayBlock: "block:me", confirm: true });
  assert.match(await tools.closeSession({ session: "main" }), /relay is running in/);
  assert.deepEqual(ended, []);
});

test("close_session lists the open sessions when the name matches none", async () => {
  const { tools, windows } = setup();
  userPane(windows, "block:u1", "notes");
  assert.match(await tools.closeSession({ session: "nope" }), /no Rex session named nope.*api/s);
});

test("close_session refuses a name shared by several sessions", async () => {
  const { tools, windows, labels, ended } = setup({ confirm: true });
  userPane(windows, "block:u1", "notes");
  labels.set("session:other", "api");
  userPane(windows, "block:u2", "more", { session: "session:other" });
  assert.match(await tools.closeSession({ session: "api" }), /2 Rex sessions are named api/);
  assert.deepEqual(ended, []);
});

test("start falls back to the repo's defaults, then the relay-wide defaults", async () => {
  const s = setup();
  writeFileSync(join(s.home, "defaults.json"), JSON.stringify({ model: "sonnet", effort: "medium" }));
  saveRegistry(join(s.home, "repos.json"), { ...loadRegistry(join(s.home, "repos.json")), web: { path: "/code/web", model: "opus" } });
  assert.match(await s.tools.start({ repo: "web", instruction: "a" }), /on opus, effort medium/);
  assert.match(await s.tools.start({ repo: "api", instruction: "b", effort: "high" }), /on sonnet, effort high/);
  const [web, api] = [...s.windows.values()].map((p) => p.argv);
  assert.deepEqual(web.slice(4, 8), ["--model", "opus", "--effort", "medium"]);
  assert.deepEqual(api.slice(4, 8), ["--model", "sonnet", "--effort", "high"]);
});

test("a worker starts with Remote Control on unless the request, repo or defaults turn it off", async () => {
  const s = setup();
  const argvOf = (name: string) => [...s.windows.values()].map((p) => p.argv).find((argv) => argv[argv.indexOf("--name") + 1] === name)!;
  await s.tools.start({ repo: "api", instruction: "a" });
  const flag = argvOf("api").indexOf("--remote-control");
  assert.deepEqual(argvOf("api").slice(flag, flag + 2), ["--remote-control", "api"]);
  assert.match(await s.tools.start({ repo: "api", instruction: "b", remote: false }), /Remote Control off/);
  assert.ok(!argvOf("api-2").includes("--remote-control"));
  saveRegistry(join(s.home, "repos.json"), { ...loadRegistry(join(s.home, "repos.json")), web: { path: "/code/web", remote: false } });
  await s.tools.start({ repo: "web", instruction: "c" });
  assert.ok(!argvOf("web").includes("--remote-control"));
  await s.tools.start({ repo: "web", instruction: "d", remote: true });
  assert.ok(argvOf("web-2").includes("--remote-control"));
  writeFileSync(join(s.home, "defaults.json"), JSON.stringify({ remote: false }));
  await s.tools.start({ repo: "api", instruction: "e" });
  assert.ok(!argvOf("api-3").includes("--remote-control"));
});

test("run clears the line, types the command and returns its output once confirmed", async () => {
  let captures = 0;
  const s = setup({ confirm: true, rex: { capture: async () => (captures++ === 0 ? "$" : "$ ls\na\n$") } });
  userPane(s.windows, "block:u1", "notes");
  assert.equal(await s.tools.run({ pane: "notes", command: "ls" }), "notes is back at its prompt. Output:\n$ ls\na\n$");
  assert.match(s.prompts[0], /^Command: ls$/m);
  assert.match(s.prompts[0], /^Folder: \/home\/notes$/m);
  assert.match(s.prompts[0], /^Shell: zsh \(pid 100\)$/m);
  assert.deepEqual(s.ops, ["key block:u1 ctrl+c", "type block:u1 ls", "key block:u1 enter"]);
});

test("run points to logs when no output can be told apart from the old screen", async () => {
  const s = setup({ confirm: true, rex: { capture: async () => "$" } });
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.run({ pane: "notes", command: "ls" }), /could not be told apart.*Use logs/);
});

test("run refuses a command that expands history without asking", async () => {
  const s = setup({ confirm: true });
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.run({ pane: "notes", command: "sudo !!" }), /Nothing run/);
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(s.ops, []);
});

test("run sends nothing when the confirmation is declined", async () => {
  const s = setup({ confirm: false });
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.run({ pane: "notes", command: "ls" }), /did not confirm/);
  assert.deepEqual(s.ops, []);
});

test("run asks even for a saved command's name or text", async () => {
  const s = setup({ confirm: false });
  userPane(s.windows, "block:u1", "notes");
  await s.tools.run({ pane: "notes", command: "dev" });
  await s.tools.run({ pane: "notes", command: "npm run dev" });
  assert.equal(s.prompts.length, 2);
  assert.match(s.prompts[0], /^Command: dev$/m);
  assert.match(s.prompts[1], /^Command: npm run dev$/m);
  assert.deepEqual(s.ops, []);
});

test("run refuses workers, the relay, Claude and a busy terminal", async () => {
  const s = setup({ confirm: true, relayBlock: "block:me" });
  await s.tools.start({ repo: "api", instruction: "a" });
  userPane(s.windows, "block:u1", "helper", { program: "claude" });
  userPane(s.windows, "block:u2", "server", { program: "node" });
  s.ops.length = 0;
  assert.match(await s.tools.run({ pane: "api", command: "ls" }), /is a worker/);
  assert.match(await s.tools.run({ pane: "me", command: "ls" }), /its own pane/);
  assert.match(await s.tools.run({ pane: "helper", command: "ls" }), /running Claude/);
  assert.match(await s.tools.run({ pane: "server", command: "ls" }), /node is running in it.*interrupt/);
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(s.ops, []);
});

test("run refuses a command with a newline or a tab", async () => {
  const s = setup({ confirm: true });
  userPane(s.windows, "block:u1", "notes");
  assert.match(await s.tools.run({ pane: "notes", command: "ls\nrm -rf /" }), /single line.*Nothing run/);
  assert.match(await s.tools.run({ pane: "notes", command: "ls\t-a" }), /single line.*Nothing run/);
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(s.ops, []);
});

test("run reports a command still running after 10 seconds", async () => {
  const state: { pane?: Pane } = {};
  const s = setup({ confirm: true, rex: { sendKey: async (_s, _id, key) => { if (key === "enter") state.pane!.canonical = true; } } });
  userPane(s.windows, "block:u1", "notes");
  state.pane = s.windows.get("block:u1");
  assert.match(await s.tools.run({ pane: "notes", command: "sleep 60" }), /^Still running in notes after 10 seconds/);
});

test("run says the command was typed when the pane closes while waiting", async () => {
  const state: { close?: () => void } = {};
  const s = setup({ confirm: true, rex: { sendKey: async (_s, _id, key) => { if (key === "enter") state.close!(); } } });
  userPane(s.windows, "block:u1", "notes");
  state.close = () => { s.windows.delete("block:u1"); };
  assert.match(await s.tools.run({ pane: "notes", command: "exit" }), /^The command was typed in notes, but its output could not be read/);
});

test("other tools work while run is waiting for the prompt", async () => {
  let blocked = false;
  let release = () => {};
  let entered = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const typed = new Promise<void>((resolve) => { entered = resolve; });
  const s = setup({
    confirm: true,
    clock: { now: () => 0, sleep: async () => { if (blocked) await gate; } },
    rex: { sendKey: async (_s, _id, key) => { if (key === "enter") { blocked = true; entered(); } } },
  });
  userPane(s.windows, "block:u1", "notes");
  const run = s.tools.run({ pane: "notes", command: "ls" });
  await typed;
  assert.match(await s.tools.repos(), /api/);
  release();
  assert.match(await run, /back at its prompt/);
});

test("interrupt presses Ctrl+C once after confirming", async () => {
  const keys: string[] = [];
  const state: { pane?: Pane } = {};
  const s = setup({ confirm: true, rex: { sendKey: async (_s, _id, key) => { keys.push(key); state.pane!.program = "zsh"; } } });
  userPane(s.windows, "block:u1", "server", { program: "node" });
  state.pane = s.windows.get("block:u1");
  assert.equal(await s.tools.interrupt({ pane: "server" }), "pressed Ctrl+C in server. It is back at its prompt.");
  assert.equal(s.prompts.length, 1);
  assert.deepEqual(keys, ["ctrl+c"]);
});

test("interrupt refuses a terminal at its prompt, workers and Claude", async () => {
  const s = setup({ confirm: true });
  await s.tools.start({ repo: "api", instruction: "a" });
  userPane(s.windows, "block:u1", "notes");
  userPane(s.windows, "block:u2", "helper", { program: "claude" });
  s.ops.length = 0;
  assert.match(await s.tools.interrupt({ pane: "notes" }), /already at its prompt/);
  assert.match(await s.tools.interrupt({ pane: "api" }), /is a worker/);
  assert.match(await s.tools.interrupt({ pane: "helper" }), /running Claude/);
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(s.ops, []);
});

test("interrupt reports a program that ignores Ctrl+C", async () => {
  const s = setup({ confirm: true });
  userPane(s.windows, "block:u1", "server", { program: "node" });
  assert.match(await s.tools.interrupt({ pane: "server" }), /not back at a prompt after 5 seconds\. It was running node \(pid 100\)/);
  assert.deepEqual(s.ops, ["key block:u1 ctrl+c"]);
});

test("start with no defaults passes no model or effort", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  assert.ok(![...s.windows.values()][0].argv.includes("--model"));
});
