import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { createRelayServer } from "../src/server.ts";
import { loadRegistry, saveRegistry } from "../src/registry.ts";
import type { Rex } from "../src/rex.ts";

const rex: Rex = {
  openTab: async () => ({ windowId: "window:1", blockId: "block:1" }),
  blocks: async () => new Map([["block:1", { windowId: "window:1", label: "api" }]]),
  program: async () => ({ name: "zsh" }),
  capture: async () => "",
  closeBlock: async () => {},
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

const connect = async (answer?: ElicitResult) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const server = createRelayServer({ rex, claude: { live: async () => [] }, home });
  const client = new Client({ name: "test", version: "0" }, answer ? { capabilities: { elicitation: {} } } : {});
  if (answer) client.setRequestHandler(ElicitRequestSchema, async () => answer);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content as Array<{ text: string }>)[0].text, isError: r.isError };
  };
  return { client, call, home };
};

test("the server exposes exactly the sixteen relay tools", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "add_repo", "close_pane", "focus", "logs", "open_pane", "own_tab", "panes", "place", "repos", "sessions", "set_repo_desc", "show_all", "start", "stop", "swap", "zoom",
  ]);
});

test("start works through the protocol", async () => {
  const { call } = await connect();
  assert.match((await call("start", { repo: "api", instruction: "hi" })).text, /started api/);
});

test("add_repo saves nothing when the pop-up is declined", async () => {
  const { call, home } = await connect({ action: "decline" });
  const out = await call("add_repo", { path: tmpdir(), name: "web" });
  assert.match(out.text, /not registered/);
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
});

test("add_repo saves when the pop-up is accepted, and the pop-up asks for no fields", async () => {
  let schema: unknown;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  const server = createRelayServer({ rex, claude: { live: async () => [] }, home });
  const client = new Client({ name: "test", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    schema = "requestedSchema" in req.params ? req.params.requestedSchema : undefined;
    return { action: "accept", content: {} };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: "add_repo", arguments: { path: tmpdir(), name: "web" } });
  assert.deepEqual(schema, { type: "object", properties: {} });
  assert.ok(loadRegistry(join(home, "repos.json")).web);
});

test("add_repo saves nothing when the pop-up is cancelled", async () => {
  const { call, home } = await connect({ action: "cancel" });
  await call("add_repo", { path: tmpdir(), name: "web" });
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
});

test("add_repo without pop-up support registers nothing and says to use relay-repos", async () => {
  const { call, home } = await connect();
  const out = await call("add_repo", { path: tmpdir(), name: "web" });
  assert.match(out.text, /relay-repos/);
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
});

test("set_repo_desc changes nothing when the pop-up is declined", async () => {
  const { call, home } = await connect({ action: "decline" });
  const out = await call("set_repo_desc", { repo: "api", desc: "New" });
  assert.match(out.text, /not changed/);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, undefined);
});

test("set_repo_desc saves when the pop-up is accepted, and the pop-up asks for no fields", async () => {
  let schema: unknown;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const server = createRelayServer({ rex, claude: { live: async () => [] }, home });
  const client = new Client({ name: "test", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    schema = "requestedSchema" in req.params ? req.params.requestedSchema : undefined;
    return { action: "accept", content: {} };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: "set_repo_desc", arguments: { repo: "api", desc: "New" } });
  assert.deepEqual(schema, { type: "object", properties: {} });
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "New");
});

test("set_repo_desc changes nothing when the pop-up is cancelled", async () => {
  const { call, home } = await connect({ action: "cancel" });
  await call("set_repo_desc", { repo: "api", desc: "New" });
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, undefined);
});

test("set_repo_desc without pop-up support changes nothing", async () => {
  const { call, home } = await connect();
  const out = await call("set_repo_desc", { repo: "api", desc: "New" });
  assert.equal(out.isError, true);
  assert.match(out.text, /nothing was changed/);
  assert.match(out.text, /relay-repos desc/);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, undefined);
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

test("open_pane asks with a choice pop-up for a new command and runs it once", async () => {
  let schema: unknown;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const opened: string[][] = [];
  const server = createRelayServer({
    rex: { ...rex, openTerminal: async (o) => { opened.push(o.argv ?? []); return { blockId: "block:2" }; } },
    claude: { live: async () => [] }, home,
  });
  const client = new Client({ name: "test", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    schema = "requestedSchema" in req.params ? req.params.requestedSchema : undefined;
    return { action: "accept", content: { choice: "Run once" } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: "open_pane", arguments: { repo: "api", command: "npm test" } });
  assert.deepEqual((schema as { properties: { choice: { enum: string[] } } }).properties.choice.enum, ["Run once", "Run and save as test"]);
  assert.equal(opened[0].at(-1), "npm test");
  assert.equal(loadRegistry(join(home, "repos.json")).api.commands, undefined);
});

test("open_pane runs nothing when the choice pop-up is declined", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  let opened = 0;
  const server = createRelayServer({
    rex: { ...rex, openTerminal: async () => { opened++; return { blockId: "block:2" }; } },
    claude: { live: async () => [] }, home,
  });
  const client = new Client({ name: "test", version: "0" }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "decline" }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: "open_pane", arguments: { repo: "api", command: "npm test" } });
  assert.equal(opened, 0);
});

test("panes and close_pane work through the protocol, and close_pane asks with a pop-up", async () => {
  const { call } = await connect({ action: "decline" });
  assert.match((await call("panes", {})).text, /Tab 1/);
  assert.match((await call("close_pane", { pane: "api" })).text, /did not confirm/);
});
