import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import {
  defaultName,
  findByPath,
  loadRegistry,
  planAdd,
  removeRepo,
  resolveRepoPath,
  saveRegistry,
  setDesc,
  updateRegistry,
  planCommand,
  setCommand,
  removeCommand,
  type Registry,
} from "../src/registry.ts";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "relay-reg-")));

const gitRepo = () => {
  const dir = tmp();
  execFileSync("git", ["init", "-q", dir]);
  return dir;
};

test("defaultName replaces characters outside the name pattern", () => {
  assert.equal(defaultName("/x/my.repo"), "my-repo");
  assert.equal(defaultName("/x/.hidden"), "_hidden");
  assert.equal(defaultName("/x/api"), "api");
});

test("planAdd uses the folder name by default", () => {
  const r = planAdd({}, { path: "/code/api", desc: "API" });
  assert.deepEqual(r, { name: "api", repo: { path: "/code/api", desc: "API" } });
});

test("planAdd refuses a taken name and suggests --name", () => {
  const reg: Registry = { api: { path: "/a/api" } };
  const r = planAdd(reg, { path: "/b/api" });
  assert.ok("error" in r && r.error.includes("--name"));
});

test("planAdd refuses a path that is already registered", () => {
  const reg: Registry = { api: { path: "/a/api" } };
  const r = planAdd(reg, { path: "/a/api", name: "other" });
  assert.ok("error" in r && r.error.includes("api"));
});

test("planAdd refuses an invalid name", () => {
  const r = planAdd({}, { path: "/a/x", name: "a b" });
  assert.ok("error" in r);
});

test("resolveRepoPath returns the git root from a subfolder", async () => {
  const repo = gitRepo();
  mkdirSync(join(repo, "sub", "deep"), { recursive: true });
  assert.equal(await resolveRepoPath(join(repo, "sub", "deep")), repo);
});

test("resolveRepoPath follows symlinks to the real path", async () => {
  const repo = gitRepo();
  const link = join(tmp(), "link");
  symlinkSync(repo, link);
  assert.equal(await resolveRepoPath(link), repo);
});

test("resolveRepoPath returns a non-git folder itself", async () => {
  const dir = tmp();
  assert.equal(await resolveRepoPath(dir), dir);
});

test("resolveRepoPath rejects a missing folder", async () => {
  await assert.rejects(resolveRepoPath(join(tmp(), "nope")));
});

test("saveRegistry and loadRegistry round-trip", () => {
  const file = join(tmp(), "repos.json");
  assert.deepEqual(loadRegistry(file), {});
  const reg: Registry = { api: { path: "/a", desc: "d" } };
  saveRegistry(file, reg);
  assert.deepEqual(loadRegistry(file), reg);
});

test("removeRepo, setDesc and findByPath", () => {
  const reg: Registry = { api: { path: "/a" }, web: { path: "/w" } };
  assert.equal(findByPath(reg, "/w"), "web");
  assert.equal(findByPath(reg, "/z"), undefined);
  assert.deepEqual(removeRepo(reg, "api"), { web: { path: "/w" } });
  assert.deepEqual(setDesc(reg, "web", "site").web, { path: "/w", desc: "site" });
});

test("planAdd collapses whitespace in the description and caps its length", () => {
  const r = planAdd({}, { path: "/a/x", desc: "one\n two\t" + "z".repeat(300) });
  assert.ok(!("error" in r));
  if (!("error" in r)) {
    assert.ok(r.repo.desc!.startsWith("one two z"));
    assert.equal(r.repo.desc!.length, 200);
  }
});

test("updateRegistry writes the result of the change", () => {
  const file = join(tmp(), "repos.json");
  saveRegistry(file, { a: { path: "/a" } });
  assert.equal(updateRegistry(file, (reg) => ({ reg: { ...reg, b: { path: "/b" } }, result: "ok" })), "ok");
  assert.deepEqual(Object.keys(loadRegistry(file)), ["a", "b"]);
});

test("updateRegistry fails clearly while another writer holds the lock", () => {
  const file = join(tmp(), "repos.json");
  mkdirSync(`${file}.lock`);
  assert.throws(() => updateRegistry(file, (reg) => ({ reg, result: null }), { waitMs: 50 }), /locked/);
});

test("loadRegistry names the file when it is not valid JSON", () => {
  const file = join(tmp(), "repos.json");
  writeFileSync(file, "{oops");
  assert.throws(() => loadRegistry(file), new RegExp(file));
});

test("planAdd refuses paths with control or invisible formatting characters", () => {
  for (const bad of ["/a/x\nPath: /evil", "/a/x‮evil", "/a/x y"]) {
    const r = planAdd({}, { path: bad, name: "x" });
    assert.ok("error" in r, JSON.stringify(bad));
  }
});

test("descriptions lose invisible formatting characters", () => {
  const r = planAdd({}, { path: "/a/x", desc: "a‮b​c" });
  assert.ok(!("error" in r) && r.repo.desc === "a b c");
});

test("planCommand accepts a named command for a registered repo", () => {
  const reg: Registry = { api: { path: "/a" } };
  assert.deepEqual(planCommand(reg, "api", "dev", "npm run dev"), { command: "npm run dev" });
});

test("planCommand refuses bad names, empty or hidden-character commands, and unknown repos", () => {
  const reg: Registry = { api: { path: "/a", commands: { dev: "npm run dev" } } };
  assert.ok("error" in planCommand(reg, "api", "a b", "x"));
  assert.ok("error" in planCommand(reg, "api", "t", "   "));
  assert.ok("error" in planCommand(reg, "api", "t", "echo a\nrm -rf /"));
  assert.ok("error" in planCommand(reg, "api", "t", "echo ‮b"));
  assert.ok("error" in planCommand(reg, "nope", "t", "x"));
  const taken = planCommand(reg, "api", "dev", "npm start");
  assert.ok("error" in taken && taken.error.includes("npm run dev"));
});

test("setCommand and removeCommand update one repo's commands", () => {
  const reg: Registry = { api: { path: "/a" } };
  const added = setCommand(reg, "api", "dev", "npm run dev");
  assert.deepEqual(added.api.commands, { dev: "npm run dev" });
  assert.deepEqual(removeCommand(added, "api", "dev").api.commands, {});
});

test("planCommand refuses commands that could look different in the pop-up than what runs", () => {
  const reg: Registry = { api: { path: "/a" } };
  for (const bad of ["echo a\u00A0b", "echo a\u2800b", "echo a\u3000b", "echo a\u115Fb", "echo hi" + " ".repeat(8) + "; rm -rf ~", "x".repeat(301)]) {
    assert.ok("error" in planCommand(reg, "api", "t", bad), JSON.stringify(bad));
  }
  assert.deepEqual(planCommand(reg, "api", "t", "npm run dev -- --port 3000"), { command: "npm run dev -- --port 3000" });
});
