import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { KEEP_SHELL_SCRIPT, makeTools, REPORT_RULE } from "../src/tools.ts";
import { nextName } from "../src/store.ts";
import { loadRegistry, saveRegistry } from "../src/registry.ts";
import type { Rex } from "../src/rex.ts";
import { ExecError } from "../src/exec.ts";
import { loadWorkers } from "../src/workers.ts";
import type { LiveSession } from "../src/claude.ts";

type Pane = { session: string; windowId: string; label: string; cwd: string; argv: string[]; screen: string; program?: string };

const programOf = (p: Pane) => {
  if (p.program) return p.program;
  if (p.argv.length === 0) return "zsh";
  if (p.argv[2] === KEEP_SHELL_SCRIPT) return p.argv.at(-1)!.split(" ")[0];
  return p.argv[0].split("/").at(-1)!;
};

const fakeRex = () => {
  const windows = new Map<string, Pane>();
  const ops: string[] = [];
  let n = 0;
  const rex: Rex = {
    async openTab(o) {
      n++;
      windows.set(`block:${n}`, { ...o, windowId: `window:${n}`, screen: "" });
      return { windowId: `window:${n}`, blockId: `block:${n}` };
    },
    async blocks(session) {
      return new Map([...windows].filter(([, p]) => p.session === session).map(([id, p]) => [id, { windowId: p.windowId, label: p.label }]));
    },
    async program(_s, id) {
      const p = windows.get(id)!;
      return { name: programOf(p), cwd: p.cwd };
    },
    async capture(_s, id) {
      return windows.get(id)!.screen;
    },
    async closeBlock(_s, id) {
      windows.delete(id);
    },
    async focusBlock(_s, id) {
      ops.push(`focus ${id}`);
      return "shown" as const;
    },
    async moveBlock(_s, id, side, anchor, ratio) {
      windows.get(id)!.windowId = windows.get(anchor)?.windowId ?? "window:me";
      ops.push(`move ${id} ${side} ${anchor}${ratio ? ` ${ratio}` : ""}`);
    },
    async swapBlocks(_s, a, b) {
      ops.push(`swap ${a} ${b}`);
    },
    async zoomBlock(_s, id, on) {
      ops.push(`zoom ${id} ${on ? "on" : "off"}`);
    },
    async moveToNewTab(_s, id, label) {
      windows.get(id)!.windowId = `window:own-${label}`;
      ops.push(`own ${id} ${label}`);
    },
    async openTerminal(o) {
      n++;
      const windowId = o.anchor ? (windows.get(o.anchor.blockId)?.windowId ?? "window:me") : `window:${n}`;
      windows.set(`block:${n}`, { session: o.session, windowId, label: o.label, cwd: o.cwd, argv: o.argv ?? [], screen: "" });
      const where = o.anchor ? `split ${o.anchor.blockId} ${o.anchor.side}${o.anchor.ratio ? ` ${o.anchor.ratio}` : ""}` : "tab";
      ops.push(`terminal ${where} ${o.cwd} ${o.label}${o.argv?.length ? ` :: ${o.argv.at(-1)}` : ""}`);
      return { blockId: `block:${n}`, windowId: o.anchor ? undefined : `window:${n}` };
    },
    async sessionOf() {
      return "session:s";
    },
    async ensureSession() {
      return "session:s";
    },
  };
  return { rex, windows, ops };
};

const setup = (opts: { busy?: boolean; live?: LiveSession[]; confirm?: boolean; rex?: Partial<Rex>; session?: (fresh?: boolean) => Promise<string>; onConfirm?: () => void; relayBlock?: string; choose?: (options: string[]) => string | null } = {}) => {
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
  const ops = fake.ops;
  const live: LiveSession[] = opts.live ?? [];
  const prompts: string[] = [];
  const tools = makeTools({
    rex,
    claude: { live: async () => live },
    session: opts.session ?? (async () => "session:s"),
    relayBlock: opts.relayBlock,
    home,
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
  });
  return { tools, windows, ops, live, home, repo, prompts };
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
  const settings = JSON.parse(w.argv[w.argv.indexOf("--settings") + 1]);
  assert.equal(settings.hooks.Stop[0].hooks[0].type, "command");
  assert.deepEqual(settings.permissions, { allow: ["SendMessage"] });
  assert.match(settings.hooks.Stop[0].hooks[0].command, /stop-hook\.ts' 'me'$/);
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

test("repos works and the Rex session is not resolved while Rex is unreachable", async () => {
  let calls = 0;
  const { tools } = setup({ session: async () => { calls++; throw new Error("connect refused"); } });
  assert.match(await tools.repos(), /api/);
  assert.equal(calls, 0);
  await assert.rejects(tools.start({ repo: "api", instruction: "a" }), /Rex is not reachable: connect refused/);
});

test("start re-resolves the Rex session once when the cached one was closed", async () => {
  const asked: boolean[] = [];
  const opened = new Map<string, Pane>();
  const { tools } = setup({
    session: async (fresh) => { asked.push(!!fresh); return fresh ? "session:new" : "session:old"; },
    rex: {
      openTab: async (o) => {
        if (o.session === "session:old") throw new ExecError("session target not found", 3);
        opened.set("block:9", { ...o, windowId: "window:9", screen: "" });
        return { windowId: "window:9", blockId: "block:9" };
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
    rex: { ...fakeRex().rex, blocks: async () => { broken = true; throw new Error("timeout"); } },
    claude: { live: async () => [] },
    session: async () => "session:s",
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
    rex: { ...fakeRex().rex, blocks: async () => null },
    claude: { live: async () => [] },
    session: async () => "session:s",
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

test("place next to me uses the relay's own pane", async () => {
  const { tools, ops } = await twoWorkers({ relayBlock: "block:me" });
  await tools.place({ pane: "api", next_to: "me" });
  assert.deepEqual(ops, ["move block:1 right block:me"]);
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
  const { tools, ops } = await twoWorkers({ relayBlock: "block:me" });
  await tools.swap({ pane: "api", other: "api-2" });
  await tools.swap({ pane: "api", other: "me" });
  assert.deepEqual(ops, ["swap block:1 block:2", "swap block:1 block:me"]);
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
  assert.deepEqual(ops, ["terminal tab /code/web shell"]);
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
  assert.deepEqual(ops, ["terminal tab /code/api dev :: npm run dev"]);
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
  assert.deepEqual(ops, ["terminal tab /code/web storybook :: npm run storybook"]);
  assert.equal(loadRegistry(join(home, "repos.json")).web.commands, undefined);
});

test("run and save saves under the suggested name and runs it", async () => {
  const { tools, ops, home } = setup({ choose: (o) => o[1] });
  assert.match(await tools.openPane({ repo: "web", command: "npm run storybook", save_as: "book" }), /saved as book/);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).web.commands, { book: "npm run storybook" });
  assert.deepEqual(ops, ["terminal tab /code/web book :: npm run storybook"]);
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
  windows.set(id, { session: "session:s", windowId: `window:${id}`, label, cwd: "/home/notes", argv: [], screen: "", ...extra });

test("panes lists the relay, workers, opened panes and the user's own panes", async () => {
  const s = setup({ relayBlock: "block:me" });
  userPane(s.windows, "block:me", "me");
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
  userPane(s.windows, "block:me", "me");
  await s.tools.place({ pane: "me", next_to: "api" });
  assert.deepEqual(s.ops, ["move block:me right block:1"]);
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
  assert.equal(s.windows.size, 1);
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

test("start with no defaults passes no model or effort", async () => {
  const s = setup();
  await s.tools.start({ repo: "api", instruction: "a" });
  assert.ok(![...s.windows.values()][0].argv.includes("--model"));
});
