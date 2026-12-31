import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { loadRegistry } from "../src/registry.ts";

const CLI = join(import.meta.dirname, "..", "bin", "relay-repos");

const setup = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "relay-home-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "relay-cli-")));
  execFileSync("git", ["init", "-q", repo]);
  mkdirSync(join(repo, "sub"));
  return { home, repo };
};

const cli = (home: string, cwd: string, ...args: string[]) => {
  const r = spawnSync(CLI, args, { cwd, env: { ...process.env, RELAY_HOME: home }, encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
};

test("add with no arguments registers the current repo under its folder name", () => {
  const { home, repo } = setup();
  const r = cli(home, join(repo, "sub"), "add", "--desc", "Test repo");
  assert.equal(r.code, 0, r.out);
  const name = repo.split("/").pop()!.replace(/[^A-Za-z0-9_-]/g, "-");
  assert.match(r.out, new RegExp(`registered ${name} -> ${repo}`));
  assert.deepEqual(loadRegistry(join(home, "repos.json"))[name], { path: repo, desc: "Test repo" });
});

test("a second add of the same repo is refused", () => {
  const { home, repo } = setup();
  cli(home, repo, "add");
  const r = cli(home, repo, "add", "--name", "other");
  assert.equal(r.code, 1);
  assert.match(r.out, /already registered/);
});

test("ls lists name, path and description", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api", "--desc", "The API");
  const r = cli(home, repo, "ls");
  assert.equal(r.code, 0);
  assert.match(r.out, /api\s+.*The API/);
  assert.ok(r.out.includes(repo));
});

test("desc with one argument sets the current repo's description", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  const r = cli(home, join(repo, "sub"), "desc", "New text");
  assert.equal(r.code, 0, r.out);
  assert.equal(loadRegistry(join(home, "repos.json")).api.desc, "New text");
});

test("rm with no argument removes the current repo", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  const r = cli(home, repo, "rm");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(loadRegistry(join(home, "repos.json")), {});
});

test("an unknown command exits 1 with usage", () => {
  const { home, repo } = setup();
  const r = cli(home, repo, "bogus");
  assert.equal(r.code, 1);
  assert.match(r.out, /usage/i);
});

test("cmd add, ls and rm manage the current repo's saved commands", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  const added = cli(home, join(repo, "sub"), "cmd", "add", "dev", "npm run dev");
  assert.equal(added.code, 0, added.out);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).api.commands, { dev: "npm run dev" });
  assert.match(cli(home, repo, "cmd", "ls").out, /dev\s+npm run dev/);
  assert.equal(cli(home, repo, "cmd", "rm", "dev").code, 0);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).api.commands, {});
});

test("cmd add --repo targets another registered repo", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  const r = cli(home, tmpdir(), "cmd", "add", "test", "npm test", "--repo", "api");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).api.commands, { test: "npm test" });
});

const readDefaults = (home: string) => JSON.parse(execFileSync("cat", [join(home, "defaults.json")], { encoding: "utf8" }));

test("defaults sets and shows the relay-wide worker model and effort", () => {
  const { home, repo } = setup();
  const r = cli(home, repo, "defaults", "--model", "sonnet", "--effort", "medium");
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(readDefaults(home), { model: "sonnet", effort: "medium" });
  assert.match(cli(home, repo, "defaults").out, /all repos: sonnet, effort medium/);
});

test("defaults changes one setting without dropping the other", () => {
  const { home, repo } = setup();
  cli(home, repo, "defaults", "--model", "sonnet", "--effort", "medium");
  cli(home, repo, "defaults", "--effort", "high");
  assert.deepEqual(readDefaults(home), { model: "sonnet", effort: "high" });
});

test("defaults --repo sets a per-repo override that defaults lists", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  assert.equal(cli(home, tmpdir(), "defaults", "--repo", "api", "--model", "opus").code, 0);
  const reg = loadRegistry(join(home, "repos.json"));
  assert.equal(reg.api.model, "opus");
  assert.match(cli(home, repo, "defaults").out, /api: opus/);
});

test("defaults --clear removes the relay-wide or one repo's defaults", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  cli(home, repo, "defaults", "--model", "sonnet");
  cli(home, repo, "defaults", "--repo", "api", "--effort", "low");
  assert.equal(cli(home, repo, "defaults", "--repo", "api", "--clear").code, 0);
  assert.equal(loadRegistry(join(home, "repos.json")).api.effort, undefined);
  assert.equal(cli(home, repo, "defaults", "--clear").code, 0);
  assert.deepEqual(readDefaults(home), {});
  assert.match(cli(home, repo, "defaults").out, /Claude Code default/);
});

test("defaults --remote turns Remote Control off and on, and --clear removes it", () => {
  const { home, repo } = setup();
  const off = cli(home, repo, "defaults", "--remote", "off");
  assert.equal(off.code, 0, off.out);
  assert.deepEqual(readDefaults(home), { remote: false });
  assert.match(cli(home, repo, "defaults").out, /Remote Control off/);
  assert.equal(cli(home, repo, "defaults", "--remote", "on").code, 0);
  assert.deepEqual(readDefaults(home), { remote: true });
  assert.equal(cli(home, repo, "defaults", "--remote", "maybe").code, 1);
  assert.equal(cli(home, repo, "defaults", "--clear").code, 0);
  assert.deepEqual(readDefaults(home), {});
});

test("defaults --suggest sets the model suggestions mode, shows it and --clear removes it", () => {
  const { home, repo } = setup();
  assert.match(cli(home, repo, "defaults").out, /model suggestions: off/);
  const r = cli(home, repo, "defaults", "--suggest", "auto");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /model suggestions: auto/);
  cli(home, repo, "defaults", "--model", "sonnet");
  assert.deepEqual(readDefaults(home), { suggest: "auto", model: "sonnet" });
  assert.match(cli(home, repo, "defaults").out, /model suggestions: auto/);
  assert.equal(cli(home, repo, "defaults", "--clear", "--suggest", "ask").code, 1);
  assert.equal(cli(home, repo, "defaults", "--clear").code, 0);
  assert.deepEqual(readDefaults(home), {});
});

test("defaults --suggest refuses an unknown mode and --repo", () => {
  const { home, repo } = setup();
  cli(home, repo, "add", "--name", "api");
  assert.equal(cli(home, repo, "defaults", "--suggest", "maybe").code, 1);
  const r = cli(home, repo, "defaults", "--repo", "api", "--suggest", "ask");
  assert.equal(r.code, 1);
  assert.match(r.out, /without --repo/);
  assert.deepEqual(loadRegistry(join(home, "repos.json")).api, { path: repo });
});

test("defaults refuses an unknown effort or a model that looks like a flag", () => {
  const { home, repo } = setup();
  assert.equal(cli(home, repo, "defaults", "--effort", "huge").code, 1);
  assert.equal(cli(home, repo, "defaults", "--model=--dangerously-skip-permissions").code, 1);
  assert.equal(cli(home, repo, "defaults", "--repo", "nope", "--model", "opus").code, 1);
});
