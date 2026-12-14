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
  openTab: async () => ({ windowId: "window:1" }),
  closeTab: async () => {},
  capture: async () => "",
  windowIds: async () => new Set(["window:1"]) as Set<string> | null,
  sessionOf: async () => "session:s",
  ensureSession: async () => "session:s",
};

const connect = async (answer?: ElicitResult) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const server = createRelayServer({ rex, claude: { live: async () => [] }, session: async () => "session:s", home });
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

test("the server exposes exactly the six relay tools", async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["add_repo", "logs", "repos", "sessions", "start", "stop"]);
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

test("add_repo saves only when the pop-up is accepted with confirm true", async () => {
  const { call, home } = await connect({ action: "accept", content: { confirm: false } });
  await call("add_repo", { path: tmpdir(), name: "web" });
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
  const yes = await connect({ action: "accept", content: { confirm: true } });
  await yes.call("add_repo", { path: tmpdir(), name: "web" });
  assert.ok(loadRegistry(join(yes.home, "repos.json")).web);
});

test("add_repo without pop-up support registers nothing and says to use relay-repos", async () => {
  const { call, home } = await connect();
  const out = await call("add_repo", { path: tmpdir(), name: "web" });
  assert.match(out.text, /relay-repos/);
  assert.equal(loadRegistry(join(home, "repos.json")).web, undefined);
});

test("a failing handler returns an error result instead of crashing", async () => {
  const broken = { ...rex, openTab: async () => { throw new Error("rex is down"); } };
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-srv-")));
  saveRegistry(join(home, "repos.json"), { api: { path: "/code/api" } });
  const server = createRelayServer({ rex: broken, claude: { live: async () => [] }, session: async () => "session:s", home });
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
