import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync } from "node:fs";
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
