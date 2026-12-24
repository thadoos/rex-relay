import type { EngineInterface } from "claude-code";
import type { SharedFile } from "./store";

type Check = (head: string) => boolean;

const HEAD_BYTES = 4096;
const MAX_NAME = 60;
const SECRET_NAME = /^\.env|(^|\.)env(\.|$)|secret|credential|passw(or)?d|private[-_ ]?key|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|key|p12|pfx)$/i;
const SECRET_KEY = "(?:SECRET|TOKEN|PASSWORD|PASSWD|API[-_]?KEY|ACCESS[-_]?KEY|PRIVATE[-_]?KEY|SERVICE[-_]?ROLE[-_]?KEY)";
const SECRET_NAME_START = `^[ \\t]*(?:export[ \\t]+)?["']?(?!-)[\\w.-]{0,80}${SECRET_KEY}[\\w-]{0,80}`;
const SECRET_TEXT = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/,
  new RegExp(`${SECRET_NAME_START}["']?[ \\t]*=[ \\t]*(?:["'][^\\r\\n]{8,}|\\S{8,})`, "im"),
  new RegExp(`${SECRET_NAME_START}["']?[ \\t]*:[ \\t]*(?:"[^"\\r\\n]{8,}"|'[^'\\r\\n]{8,}'|[^\\s"']{8,})[,;]?[ \\t]*(?:#.*)?\\r?$`, "im"),
  new RegExp(`${SECRET_KEY}(?:[-_]?KEY)?["']?\\s{0,5}[:=]\\s{0,5}["'][^\\s"']{8,}["']`, "i"),
  /\b\w{2,20}:\/\/[^\s:/@]{0,100}:[^\s@/]{1,200}@/,
  /\bAuthorization["']?\s{0,5}[:=]\s{0,5}["']?(?:Bearer|Basic)\s{1,5}[\w.+/=~-]{8,}/i,
  /\b(?:[sr]k_live_\w{8,}|sk-[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}\b|xox[abprs]-[\w-]{10,}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.)/,
];
const SCAN_BYTES = 4 * 1024 * 1024;
const SCAN_OVERLAP = 4096;
const ZIP_ENTRY = "PK\x01\x02";

const startsWith =
  (signature: string): Check =>
  (head) =>
    head.startsWith(signature);
const isText: Check = (head) => !head.includes("\0");
const isVideo: Check = (head) => head.slice(4, 8) === "ftyp";
const isWebp: Check = (head) => head.startsWith("RIFF") && head.slice(8, 12) === "WEBP";

const CHECKS = new Map<string, Check>([
  ["png", startsWith("\x89PNG")],
  ["jpg", startsWith("\xff\xd8\xff")],
  ["jpeg", startsWith("\xff\xd8\xff")],
  ["gif", startsWith("GIF8")],
  ["webp", isWebp],
  ["mp4", isVideo],
  ["mov", isVideo],
  ["pdf", startsWith("%PDF-")],
  ["zip", startsWith("PK\x03\x04")],
  ["html", isText],
  ["md", isText],
  ["txt", isText],
  ["csv", isText],
]);

const zipEntries = (bytes: string): string[] => {
  const names: string[] = [];
  for (let at = bytes.indexOf(ZIP_ENTRY); at >= 0; at = bytes.indexOf(ZIP_ENTRY, at + ZIP_ENTRY.length)) {
    const length = bytes.charCodeAt(at + 28) + bytes.charCodeAt(at + 29) * 256;
    names.push(bytes.slice(at + 46, at + 46 + length));
  }
  return names;
};

const zipHoldsSecrets: Check = (bytes) => zipEntries(bytes).some((entry) => entry.split("/").some((part) => SECRET_NAME.test(part)));
const textHoldsSecrets: Check = (text) => SECRET_TEXT.some((pattern) => pattern.test(text));

async function attachmentsDir($: EngineInterface): Promise<string> {
  return `${await $.env.get("HOME")}/.claude/relay-attachments`;
}

async function resolved($: EngineInterface, path: string): Promise<string> {
  return (await $.fs.stat(path, { resolve: true })).realPath ?? path;
}

async function repoFolders($: EngineInterface): Promise<string[]> {
  const root = await $.session.root();
  const listed = await $.process.run(["git", "-C", root, "worktree", "list", "--porcelain"]).catch(() => undefined);
  if (listed?.exitCode !== 0) return [root];
  const worktrees = listed.stdout.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
  return [root, ...worktrees];
}

async function chunkAt($: EngineInterface, source: string, offset: number): Promise<string> {
  const { base64 } = await $.fs.read(source, { as: "bytes", offset, length: SCAN_BYTES });
  return atob(base64);
}

async function textFileHoldsSecrets($: EngineInterface, source: string, size: number): Promise<boolean> {
  for (let offset = 0; ; offset += SCAN_BYTES - SCAN_OVERLAP) {
    if (textHoldsSecrets(await chunkAt($, source, offset))) return true;
    if (offset + SCAN_BYTES >= size) return false;
  }
}

async function holdsSecrets($: EngineInterface, source: string, extension: string, size: number): Promise<boolean> {
  if (extension === "zip") return zipHoldsSecrets(await chunkAt($, source, Math.max(0, size - SCAN_BYTES)));
  return CHECKS.get(extension) === isText && textFileHoldsSecrets($, source, size);
}

async function pathOutsideWork($: EngineInterface, path: string): Promise<string | undefined> {
  if (!path.startsWith("/")) return undefined;
  const folders = [await $.session.cwd(), ...(await repoFolders($)), "/tmp", await $.env.get("TMPDIR"), await attachmentsDir($)];
  const source = await resolved($, path);
  for (const folder of folders) {
    const root = folder ? await resolved($, folder).catch(() => undefined) : undefined;
    if (root && source.startsWith(`${root.replace(/\/$/, "")}/`)) return undefined;
  }
  return source;
}

export type Approval = { source: string; reason: string };

export async function approvalNeeded($: EngineInterface, path: string): Promise<Approval | undefined> {
  if (!path.startsWith("/")) return undefined;
  const outside = await pathOutsideWork($, path);
  if (outside !== undefined) return { source: outside, reason: `${outside} is outside this project and the temp folders. Share it with the user's phone?` };
  const source = await resolved($, path);
  return /\.zip$/i.test(source) ? { source, reason: `${source} is a zip, and the files inside it are not checked for secrets. Share it with the user's phone?` } : undefined;
}

export const fileLines = ({ path, caption }: SharedFile) => [caption, `Attached file: ${path}`].filter(Boolean).join("\n");

export async function shareFile($: EngineInterface, path: string, caption: string, approved: ReadonlySet<string>): Promise<SharedFile> {
  if (!path.startsWith("/")) throw new Error("the path must be absolute");
  const entry = await $.fs.stat(path);
  if (entry.isLink) throw new Error("it is a link; share the file it points to");
  if (entry.kind !== "file") throw new Error("it is not a file");
  const source = await resolved($, path);
  const approval = await approvalNeeded($, source);
  if (approval && !approved.has(approval.source)) throw new Error("it is a zip or outside the project and temp folders, and was not approved");
  const name = source.slice(source.lastIndexOf("/") + 1);
  if (SECRET_NAME.test(name)) throw new Error("its name suggests it holds secrets");
  const dot = name.lastIndexOf(".");
  const extension = name.slice(dot + 1).toLowerCase();
  const check = CHECKS.get(extension);
  if (dot < 1 || !check) throw new Error(`only these types can be shared: ${[...CHECKS.keys()].join(", ")}`);
  const { base64 } = await $.fs.read(source, { as: "bytes", offset: 0, length: HEAD_BYTES });
  if (!check(atob(base64))) throw new Error(`its content is not ${extension}`);
  if (await holdsSecrets($, source, extension, entry.size)) throw new Error("its content looks like it holds secrets");
  const label = name.slice(0, dot).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, MAX_NAME) || "file";
  const unique = Math.floor(Math.random() * 1_000_000);
  const copy = `${await attachmentsDir($)}/${await $.clock.now()}-${unique}-${label}.${extension === "jpeg" ? "jpg" : extension}`;
  await $.fs.copy(source, copy);
  const { size, mtimeMs } = await $.fs.stat(copy);
  return { path: copy, caption: caption.replace(/\s+/g, " ").trim(), size, mtimeMs };
}
