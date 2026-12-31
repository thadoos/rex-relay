import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createRelayServer, type ServerDeps } from "../src/server.ts";
import { loadRegistry, saveRegistry } from "../src/registry.ts";
import type { Rex } from "../src/rex.ts";

const rex: Rex = {
  openTab: async () => ({ windowId: "window:1", blockId: "block:1" }),
  blocks: async () => new Map([["block:1", { windowId: "window:1", label: "api" }]]),
  program: async () => ({ name: "zsh" }),
  capture: async () => "",
  input: async () => ({ echo: false, canonical: false }),
  sendText: async () => {},
  sendKey: async () => {},
  closeBlock: async () => {},
  closeIfEmpty: async () => false,
  closeSession: async () => {},
  focusBlock: async () => "shown" as const,
  moveBlock: async () => {},
  swapBlocks: async () => {},
  zoomBlock: async () => {},
  moveToNewTab: async () => "window:3",
  moveWindow: async () => {},
  openTerminal: async () => ({ blockId: "block:2", windowId: "window:2" }),
  sessions: async () => [{ id: "session:s", label: "api" }],
  newSession: async () => ({ session: "session:s", windowId: "window:1", blockId: "block:1" }),
};

const connect = async (over: Partial<Rex> = {}, deps: Partial<ServerDeps> = {}) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const server = createRelayServer({
    rex: { ...rex, ...over }, claude: { live: async () => [] }, home,
    attachmentsDir: join(home, "relay-attachments"),
    reportsDir: join(home, "relay-reports"),
    ...deps,
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as Array<{ text: string }>)[0].text, isError: r.isError };
  };
  const ask = async (name: string, args: Record<string, unknown>) => {
    const out = await call(name, args);
    const id = /^\[relay question ([0-9a-f-]{36})\] Waiting for the user's answer\. Nothing was done yet\.$/.exec(out.text)?.[1];
    assert.ok(id, out.text);
    assert.ok(!out.isError);
    return id;
  };
  const question = async (id: string) => JSON.parse((await call("pending_question", { id })).text) as { message: string; options: string[] };
  const answer = (id: string, choice: string) => call("answer_question", { id, choice });
  return { client, call, ask, question, answer, home };
};

const report = (home: string, id: string, summary: string) => {
  const dir = join(home, "relay-reports", "me", "api");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, state: "needs-you", summary, resolved: false }));
};

test("the server exposes exactly the twenty-one relay tools", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "add_repo", "answer_question", "close_pane", "close_session", "focus", "interrupt", "logs", "open_pane", "own_tab", "panes", "pending_question", "place", "repos", "run", "sessions", "set_repo_desc", "show_all", "start", "stop", "swap", "zoom",
  ]);
});

test("the relay agent lists every server tool, so its mod can call them", async () => {
  const { client } = await connect();
  const agent = readFileSync(new URL("../agents/relay.md", import.meta.url), "utf8");
  const listed = /^tools: (.*)$/m.exec(agent)?.[1].split(", ") ?? [];
  const names = (await client.listTools()).tools.map((t) => `mcp__relay__${t.name}`);
  assert.deepEqual(names.filter((name) => !listed.includes(name)), []);
});

test("the relay is told to check live for every status question", async () => {
  const { client } = await connect();
  const sessions = (await client.listTools()).tools.find((t) => t.name === "sessions");
  assert.match(sessions?.description ?? "", /every time the user asks about a worker's status/);
  const agent = readFileSync(new URL("../agents/relay.md", import.meta.url), "utf8");
  assert.match(agent, /call sessions in this same turn, every time/);
});

test("only the two question tools are hidden from the model", async () => {
  const { client } = await connect();
  const hidden = (await client.listTools()).tools.filter((t) => t._meta !== undefined);
  assert.deepEqual(hidden.map((t) => t.name).sort(), ["answer_question", "pending_question"]);
  for (const t of hidden) assert.deepEqual(t._meta, { ui: { visibility: ["app"] } });
});

test("start works through the protocol", async () => {
  const { call } = await connect();
  assert.match((await call("start", { repo: "api", instruction: "hi" })).text, /started api/);
});

test("add_repo asks, then registers only on yes", async () => {
  const { ask, question, answer, home } = await connect();
  const first = await ask("add_repo", { path: tmpdir(), name: "web" });
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
  const asked = await question(first);
  assert.match(asked.message, /^Name: web$/m);
  assert.deepEqual(asked.options, ["Register", "Cancel"]);
  assert.match((await answer(first, "Cancel")).text, /did not confirm/);
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
  const second = await ask("add_repo", { path: tmpdir(), name: "web" });
  assert.match((await answer(second, "Register")).text, /registered web/);
  assert.ok(loadRegistry(join(home, "repos.json")).web);
});

test("set_repo_desc asks, then changes only on yes", async () => {
  const { ask, question, answer, home } = await connect();
  const first = await ask("set_repo_desc", { repo: "api", desc: "New" });
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, undefined);
  assert.deepEqual((await question(first)).options, ["Change", "Cancel"]);
  assert.match((await answer(first, "Cancel")).text, /did not confirm/);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, undefined);
  const second = await ask("set_repo_desc", { repo: "api", desc: "New" });
  await answer(second, "Change");
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "New");
});

test("logs of the user's pane asks, then shows only on yes", async () => {
  const { ask, question, answer } = await connect({ capture: async () => "secret screen" });
  const first = await ask("logs", { pane: "api" });
  assert.deepEqual((await question(first)).options, ["Show", "Cancel"]);
  const refused = (await answer(first, "Cancel")).text;
  assert.match(refused, /did not confirm/);
  assert.doesNotMatch(refused, /secret screen/);
  assert.equal((await answer(await ask("logs", { pane: "api" }), "Show")).text, "secret screen");
});

test("close_pane asks, then closes only on yes", async () => {
  let closed = 0;
  const { ask, question, answer } = await connect({ closeBlock: async () => { closed++; } });
  const first = await ask("close_pane", { pane: "api" });
  assert.deepEqual((await question(first)).options, ["Close", "Cancel"]);
  assert.match((await answer(first, "Cancel")).text, /did not confirm/);
  assert.equal(closed, 0);
  assert.match((await answer(await ask("close_pane", { pane: "api" }), "Close")).text, /closed api/);
  assert.equal(closed, 1);
});

test("close_session asks, then closes only on yes", async () => {
  let closed = 0;
  const { ask, question, answer } = await connect({ closeSession: async () => { closed++; } });
  const first = await ask("close_session", { session: "api" });
  assert.deepEqual((await question(first)).options, ["Close", "Cancel"]);
  assert.match((await answer(first, "Cancel")).text, /did not confirm/);
  assert.equal(closed, 0);
  assert.match((await answer(await ask("close_session", { session: "api" }), "Close")).text, /closed the api Rex session/);
  assert.equal(closed, 1);
});

test("stop asks about unaddressed reports, then stops only on yes", async () => {
  let closed = 0;
  const { call, ask, question, answer, home } = await connect({ closeBlock: async () => { closed++; } });
  await call("start", { repo: "api", instruction: "a" });
  report(home, "001", "which colour?");
  const first = await ask("stop", { worker: "api" });
  assert.deepEqual((await question(first)).options, ["Stop", "Cancel"]);
  assert.match((await answer(first, "Cancel")).text, /did not confirm/);
  assert.equal(closed, 0);
  assert.match((await answer(await ask("stop", { worker: "api" }), "Stop")).text, /closed api/);
  assert.equal(closed, 1);
  assert.equal(existsSync(join(home, "relay-reports", "me", "api", "001.json")), false);
});

test("a question id works once, and an unknown one is an error", async () => {
  const { call, ask, answer } = await connect();
  const id = await ask("set_repo_desc", { repo: "api", desc: "New" });
  await answer(id, "Cancel");
  assert.equal((await answer(id, "Change")).isError, true);
  assert.equal((await call("pending_question", { id })).isError, true);
  assert.equal((await answer("nope", "Change")).isError, true);
});

test("a question whose content changed is asked again and nothing happens", async () => {
  const { ask, question, answer, home } = await connect();
  const first = await ask("set_repo_desc", { repo: "api", desc: "New" });
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api", desc: "Changed" } });
  const again = await ask("answer_question", { id: first, choice: "Change" });
  assert.match((await question(again)).message, /^Old description: Changed$/m);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "Changed");
  await answer(again, "Change");
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "New");
});

test("stop asks again when a report arrives before the answer", async () => {
  let closed = 0;
  const { call, ask, question, home } = await connect({ closeBlock: async () => { closed++; } });
  await call("start", { repo: "api", instruction: "a" });
  report(home, "001", "which colour?");
  const first = await ask("stop", { worker: "api" });
  report(home, "002", "which size?");
  const again = await ask("answer_question", { id: first, choice: "Stop" });
  assert.match((await question(again)).message, /which size\?/);
  assert.equal(closed, 0);
});

test("Cancel never acts, even when the question is no longer needed", async () => {
  let closed = 0;
  const { call, ask, answer, home } = await connect({ closeBlock: async () => { closed++; } });
  await call("start", { repo: "api", instruction: "a" });
  report(home, "001", "which colour?");
  const id = await ask("stop", { worker: "api" });
  rmSync(join(home, "relay-reports", "me", "api", "001.json"));
  assert.match((await answer(id, "Cancel")).text, /did not confirm/);
  assert.equal(closed, 0);
});

test("other tools work while a question is pending", async () => {
  const { call, ask } = await connect();
  await ask("set_repo_desc", { repo: "api", desc: "New" });
  assert.match((await call("repos", {})).text, /api/);
});

test("a failing handler returns an error result instead of crashing", async () => {
  const broken = { ...rex, openTab: async () => { throw new Error("rex is down"); } };
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const server = createRelayServer({ rex: broken, claude: { live: async () => [] }, home });
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = await client.callTool({ name: "start", arguments: { repo: "api", instruction: "x" } });
  assert.equal(r.isError, true);
  assert.match((r.content as Array<{ text: string }>)[0].text, /rex is down/);
});

test("start rejects an unknown effort level", async () => {
  const { call } = await connect();
  const out = await call("start", { repo: "api", instruction: "hi", effort: "extreme" });
  assert.equal(out.isError, true);
});

test("place rejects an unknown side and an out-of-range size", async () => {
  const { call } = await connect();
  assert.equal((await call("place", { worker: "api", next_to: "me", side: "diagonal" })).isError, true);
  assert.equal((await call("place", { worker: "api", next_to: "me", ratio: 100 })).isError, true);
});

test("open_pane asks with choices for a new command and runs it once", async () => {
  const opened: string[][] = [];
  const { ask, question, answer, home } = await connect({ openTerminal: async (o) => { opened.push(o.argv ?? []); return { blockId: "block:2" }; } });
  const id = await ask("open_pane", { repo: "api", command: "npm test" });
  assert.equal(opened.length, 0);
  assert.deepEqual((await question(id)).options, ["Run once", "Run and save as test", "Cancel"]);
  await answer(id, "Run once");
  assert.equal(opened[0].at(-1), "npm test");
  assert.equal(loadRegistry(join(home, "repos.json")).api.commands, undefined);
});

test("open_pane runs nothing on Cancel", async () => {
  let opened = 0;
  const { ask, answer } = await connect({ openTerminal: async () => { opened++; return { blockId: "block:2" }; } });
  const out = await answer(await ask("open_pane", { repo: "api", command: "npm test" }), "Cancel");
  assert.match(out.text, /did not confirm/);
  assert.equal(opened, 0);
});

const stillClock = { now: () => 0, sleep: async () => {} };

test("run asks, then types only on yes", async () => {
  const typed: string[] = [];
  const { ask, question, answer } = await connect(
    { program: async () => ({ name: "zsh", cwd: "/code/api", pid: 7 }), sendText: async (_s, _b, t) => { typed.push(t); } },
    { processGroup: async () => [{ pid: 7, args: "-zsh" }], clock: stillClock },
  );
  const first = await ask("run", { pane: "api", command: "npm test" });
  const asked = await question(first);
  assert.deepEqual(asked.options, ["Run", "Cancel"]);
  assert.match(asked.message, /^Command: npm test$/m);
  assert.match((await answer(first, "Cancel")).text, /did not confirm/);
  assert.deepEqual(typed, []);
  await answer(await ask("run", { pane: "api", command: "npm test" }), "Run");
  assert.deepEqual(typed, ["npm test"]);
});

test("run asks again when the folder changed before the answer", async () => {
  let cwd = "/code/api";
  const typed: string[] = [];
  const { ask, question } = await connect(
    { program: async () => ({ name: "zsh", cwd, pid: 7 }), sendText: async (_s, _b, t) => { typed.push(t); } },
    { processGroup: async () => [{ pid: 7, args: "-zsh" }], clock: stillClock },
  );
  const first = await ask("run", { pane: "api", command: "npm test" });
  cwd = "/code/web";
  const again = await ask("answer_question", { id: first, choice: "Run" });
  assert.match((await question(again)).message, /^Folder: \/code\/web$/m);
  assert.deepEqual(typed, []);
});

test("run asks again when another terminal took over the name", async () => {
  let pid = 7;
  const sent: string[] = [];
  const { ask, question } = await connect(
    {
      program: async () => ({ name: "zsh", cwd: "/code/api", pid }),
      sendText: async (_s, _b, t) => { sent.push(t); },
      sendKey: async (_s, _b, key) => { sent.push(key); },
    },
    { processGroup: async (p) => [{ pid: p, args: "-zsh" }], clock: stillClock },
  );
  const first = await ask("run", { pane: "api", command: "npm test" });
  pid = 8;
  const again = await ask("answer_question", { id: first, choice: "Run" });
  assert.match((await question(again)).message, /^Shell: zsh \(pid 8\)$/m);
  assert.deepEqual(sent, []);
});

test("interrupt asks again when another program took over", async () => {
  let pid = 7;
  const keys: string[] = [];
  const { ask, question } = await connect(
    {
      program: async () => ({ name: "node", cwd: "/code/api", pid }),
      input: async () => ({ echo: true, canonical: true }),
      sendKey: async (_s, _b, key) => { keys.push(key); },
    },
    { processGroup: async (p) => [{ pid: p, args: "node x" }], clock: stillClock },
  );
  const first = await ask("interrupt", { pane: "api" });
  pid = 8;
  const again = await ask("answer_question", { id: first, choice: "Press Ctrl+C" });
  assert.match((await question(again)).message, /^Running: node \(pid 8\)$/m);
  assert.deepEqual(keys, []);
});

test("panes works through the protocol", async () => {
  const { call } = await connect();
  assert.match((await call("panes", {})).text, /Tab 1/);
});
