import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { makeTools, REPORT_RULE } from "../src/tools.ts";
import { nextWorkerName } from "../src/workers.ts";
import { loadRegistry, saveRegistry } from "../src/registry.ts";
import type { Rex } from "../src/rex.ts";
import { ExecError } from "../src/exec.ts";
import { loadWorkers } from "../src/workers.ts";
import type { LiveSession } from "../src/claude.ts";

type Opened = { session: string; label: string; cwd: string; argv: string[] };

const fakeRex = () => {
  const windows = new Map<string, Opened & { screen: string }>();
  let n = 0;
  const rex: Rex = {
    async openTab(o) {
      const id = `window:${++n}`;
      windows.set(id, { ...o, screen: "" });
      return { windowId: id };
    },
    async closeTab(_s, id) {
      windows.delete(id);
    },
    async capture(_s, id) {
      return windows.get(id)!.screen;
    },
    async windowIds(session) {
      return new Set([...windows].filter(([, w]) => w.session === session).map(([id]) => id));
    },
    async sessionOf() {
      return "session:s";
    },
    async ensureSession() {
      return "session:s";
    },
  };
  return { rex, windows };
};

const setup = (opts: { live?: LiveSession[]; confirm?: boolean; rex?: Partial<Rex>; session?: (fresh?: boolean) => Promise<string>; onConfirm?: () => void } = {}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-tools-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "relay-repo-")));
  execFileSync("git", ["init", "-q", repo]);
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api", desc: "The API" } });
  const fake = fakeRex();
  const rex: Rex = { ...fake.rex, ...opts.rex };
  const windows = fake.windows;
  const live: LiveSession[] = opts.live ?? [];
  const prompts: string[] = [];
  const tools = makeTools({
    rex,
    claude: { live: async () => live },
    session: opts.session ?? (async () => "session:s"),
    home,
    confirm: async (msg: string) => {
      prompts.push(msg);
      opts.onConfirm?.();
      return opts.confirm ?? false;
    },
  });
  return { tools, windows, live, home, repo, prompts };
};

test("nextWorkerName counts up from the repo name", () => {
  assert.equal(nextWorkerName("api", new Set()), "api");
  assert.equal(nextWorkerName("api", new Set(["api"])), "api-2");
  assert.equal(nextWorkerName("api", new Set(["api", "api-2"])), "api-3");
});

test("repos lists names, paths and descriptions", async () => {
  const { tools } = setup();
  const out = await tools.repos();
  assert.match(out, /api/);
  assert.match(out, /\/code\/api/);
  assert.match(out, /The API/);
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
  assert.deepEqual(w.argv, ["claude", "--no-chrome", "--name", "api", "--append-system-prompt", REPORT_RULE, "--", instruction]);
  assert.equal(w.cwd, "/code/api");
  assert.equal(w.label, "api");
  assert.equal(w.session, "session:s");
  assert.match(out, /started api/);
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
  const out = await tools.logs({ worker: "api", lines: 3 });
  assert.equal(out, "line 297\nline 298\nline 299");
});

test("logs and stop refuse sessions that are not relay workers", async () => {
  const { tools } = setup({ live: [{ pid: 1, name: "me" }] });
  assert.match(await tools.logs({ worker: "me" }), /not a relay worker/);
  assert.match(await tools.stop({ worker: "me" }), /not a relay worker/);
  assert.match(await tools.stop({ worker: "ghost" }), /not a relay worker/);
});

test("stop closes the worker's tab and forgets it", async () => {
  const { tools, windows } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  assert.match(await tools.stop({ worker: "api" }), /closed api/);
  assert.equal(windows.size, 0);
  assert.match(await tools.logs({ worker: "api" }), /not a relay worker/);
});

test("addRepo registers nothing when the confirmation is declined", async () => {
  const { tools, home, repo, prompts } = setup({ confirm: false });
  const out = await tools.addRepo({ path: repo, name: "web", desc: "Site" });
  assert.match(out, /not registered/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], new RegExp(`^Path: ${repo}$`, "m"));
  assert.match(prompts[0], /^Name: web$/m);
  assert.match(prompts[0], /^Description: Site$/m);
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
});

test("addRepo registers after the confirmation is accepted", async () => {
  const { tools, home, repo } = setup({ confirm: true });
  assert.match(await tools.addRepo({ path: repo, name: "web" }), /registered web/);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).web, { path: repo });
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

test("repos works and the Rex session is not resolved while Rex is unreachable", async () => {
  let calls = 0;
  const { tools } = setup({ session: async () => { calls++; throw new Error("connect refused"); } });
  assert.match(await tools.repos(), /api/);
  assert.equal(calls, 0);
  await assert.rejects(tools.start({ repo: "api", instruction: "a" }), /Rex is not reachable: connect refused/);
});

test("start re-resolves the Rex session once when the cached one was closed", async () => {
  const asked: boolean[] = [];
  const opened = new Map<string, Opened & { screen: string }>();
  const { tools } = setup({
    session: async (fresh) => { asked.push(!!fresh); return fresh ? "session:new" : "session:old"; },
    rex: {
      openTab: async (o) => {
        if (o.session === "session:old") throw new ExecError("session target not found", 3);
        opened.set("window:9", { ...o, screen: "" });
        return { windowId: "window:9" };
      },
    },
  });
  assert.match(await tools.start({ repo: "api", instruction: "a" }), /started api/);
  assert.equal([...opened.values()][0].session, "session:new");
  assert.deepEqual(asked.slice(-2), [false, true]);
});

test("a Rex error while checking tabs keeps the workers on record", async () => {
  let broken = false;
  const { tools, home } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  const before = loadWorkers(join(home, "workers.json"));
  const flaky = makeTools({
    rex: { ...fakeRex().rex, windowIds: async () => { broken = true; throw new Error("timeout"); } },
    claude: { live: async () => [] },
    session: async () => "session:s",
    home,
    confirm: async () => false,
  });
  await assert.rejects(flaky.sessions(), /timeout/);
  assert.ok(broken);
  assert.deepEqual(loadWorkers(join(home, "workers.json")), before);
});

test("a Rex session that no longer exists drops its workers", async () => {
  const { tools, home } = setup();
  await tools.start({ repo: "api", instruction: "a" });
  const gone = makeTools({
    rex: { ...fakeRex().rex, windowIds: async () => null },
    claude: { live: async () => [] },
    session: async () => "session:s",
    home,
    confirm: async () => false,
  });
  assert.equal(await gone.sessions(), "No workers running.");
  assert.deepEqual(loadWorkers(join(home, "workers.json")), {});
});

test("addRepo checks for clashes again after the user confirms", async () => {
  let homeDir = "";
  const s = setup({
    confirm: true,
    onConfirm: () => saveRegistry(join(homeDir, "repos.json"), { ...loadRegistry(join(homeDir, "repos.json")), web: { path: "/other" } }),
  });
  homeDir = s.home;
  assert.match(await s.tools.addRepo({ path: s.repo, name: "web" }), /taken/);
  assert.deepEqual(loadRegistry(join(homeDir, "repos.json")).web, { path: "/other" });
});

test("addRepo flattens a description that tries to fake extra pop-up lines", async () => {
  const { tools, home, repo, prompts } = setup({ confirm: true });
  await tools.addRepo({ path: repo, name: "web", desc: "site\nPath: /evil\tx" });
  assert.equal(prompts[0].match(/^Path:/gm)?.length, 1);
  assert.equal(loadRegistry(join(home, "repos.json")).web.desc, "site Path: /evil x");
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
