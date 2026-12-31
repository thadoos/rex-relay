import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const BIN = join(import.meta.dirname, "..", "bin");
const NO_SESSION = "relay: no previous relay session to resume. Start one with: relay\n";

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const FAKE_CLAUDE = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "agents --json") {
  process.stdout.write(process.env.FAKE_AGENTS ?? "[]");
} else {
  require("fs").writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: args, cwd: process.cwd() }));
}
`;

const setup = () => {
  const root = temp("relay-root-");
  const home = temp("relay-home-");
  const work = temp("relay-work-");
  mkdirSync(join(root, "bin"));
  for (const name of ["relay", "lib.sh"]) copyFileSync(join(BIN, name), join(root, "bin", name));
  chmodSync(join(root, "bin", "relay"), 0o755);
  const claude = join(work, "claude");
  writeFileSync(claude, FAKE_CLAUDE);
  chmodSync(claude, 0o755);
  const saved = join(work, "saved project");
  mkdirSync(saved);
  return { root, home, work, saved, claude, record: join(work, "record.json") };
};

type Setup = ReturnType<typeof setup>;

const writeSession = (s: Setup, content: string) => {
  const dir = join(s.home, ".claude", "relay-reports", "me");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.json"), content);
};

const relay = (s: Setup, args: string[], extra: Record<string, string> = {}) => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: s.home,
    RELAY_CLAUDE: s.claude,
    RELAY_NODE: process.execPath,
    FAKE_RECORD: s.record,
  };
  delete env.RELAY_CWD;
  delete env.RELAY_HOME;
  delete env.FAKE_AGENTS;
  const r = spawnSync(join(s.root, "bin", "relay"), args, { cwd: s.work, env: { ...env, ...extra }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const launched = (s: Setup): { argv: string[]; cwd: string } => JSON.parse(readFileSync(s.record, "utf8"));

const flags = (s: Setup) => [
  "--agent", "relay", "--name", "me", "--no-chrome", "--remote-control",
  "--mcp-config", join(s.root, "mcp.json"), "--strict-mcp-config",
  "--plugin-dir", join(s.root, "mods", "relay"),
];

const assertRefused = (s: Setup, r: ReturnType<typeof relay>, message: string) => {
  assert.equal(r.code, 1, r.err);
  assert.equal(r.err, message);
  assert.equal(existsSync(s.record), false);
};

test("plain launch passes no --resume even when a session is saved", () => {
  const s = setup();
  writeSession(s, JSON.stringify({ id: "abc-123", cwd: s.saved }));
  const r = relay(s, ["--model", "opus"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(launched(s), { argv: [...flags(s), "--model", "opus"], cwd: s.root });
});

test("plain launch starts in RELAY_CWD", () => {
  const s = setup();
  const r = relay(s, [], { RELAY_CWD: s.work });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(launched(s), { argv: flags(s), cwd: s.work });
});

test("resume passes the saved id before the extra args and starts in the saved folder", () => {
  const s = setup();
  writeSession(s, JSON.stringify({ id: "abc-123", cwd: s.saved }));
  const r = relay(s, ["resume", "--model", "opus", "two words", "resume"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(launched(s), {
    argv: [...flags(s), "--resume", "abc-123", "--model", "opus", "two words", "resume"],
    cwd: s.saved,
  });
});

test("resume without extra args passes only the saved id", () => {
  const s = setup();
  writeSession(s, JSON.stringify({ id: "abc-123", cwd: s.saved }));
  const r = relay(s, ["resume"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(launched(s), { argv: [...flags(s), "--resume", "abc-123"], cwd: s.saved });
});

test("the saved folder wins over RELAY_CWD on resume", () => {
  const s = setup();
  writeSession(s, JSON.stringify({ id: "abc-123", cwd: s.saved }));
  const r = relay(s, ["resume"], { RELAY_CWD: s.work });
  assert.equal(r.code, 0, r.err);
  assert.equal(launched(s).cwd, s.saved);
});

test("resume without a session file exits 1 without launching", () => {
  const s = setup();
  assertRefused(s, relay(s, ["resume"]), NO_SESSION);
});

const unusable: [string, string][] = [
  ["is empty", ""],
  ["is not JSON", "{nope"],
  ["holds null", "null"],
  ["has no id", JSON.stringify({ cwd: "/" })],
  ["has no cwd", JSON.stringify({ id: "abc-123" })],
  ["has an empty id", JSON.stringify({ id: "", cwd: "/" })],
  ["has an empty cwd", JSON.stringify({ id: "abc-123", cwd: "" })],
  ["has a non-string id", JSON.stringify({ id: 7, cwd: "/" })],
  ["has a non-string cwd", JSON.stringify({ id: "abc-123", cwd: 7 })],
];

for (const [label, content] of unusable) {
  test(`resume exits 1 without launching when the session file ${label}`, () => {
    const s = setup();
    writeSession(s, content);
    assertRefused(s, relay(s, ["resume"]), NO_SESSION);
  });
}

test("resume exits 1 without launching when the saved folder is gone", () => {
  const s = setup();
  const gone = join(s.work, "gone");
  writeSession(s, JSON.stringify({ id: "abc-123", cwd: gone }));
  assertRefused(s, relay(s, ["resume"]), `relay: the previous session's folder no longer exists: ${gone}\n`);
});

test("resume is refused while a session named me is running", () => {
  const s = setup();
  writeSession(s, JSON.stringify({ id: "abc-123", cwd: s.saved }));
  const r = relay(s, ["resume"], { FAKE_AGENTS: JSON.stringify([{ name: "me", pid: 4242 }]) });
  assertRefused(s, r, "relay: a session named me is already running (pid 4242). Close it first.\n");
});
