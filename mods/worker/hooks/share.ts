import type { EngineInterface } from "claude-code";
import type { SharedFile } from "./store";

type Check = (head: string) => boolean;

const HEAD_BYTES = 4096;
const MAX_NAME = 60;
const SECRET_NAME = /^\.env|secret|credential|passw(or)?d|private[-_ ]?key|^id_(rsa|dsa|ecdsa|ed25519)/i;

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

async function attachmentsDir($: EngineInterface): Promise<string> {
  return `${await $.env.get("HOME")}/.claude/relay-attachments`;
}

async function resolved($: EngineInterface, path: string): Promise<string> {
  return (await $.fs.stat(path, { resolve: true })).realPath ?? path;
}

export async function pathOutsideWork($: EngineInterface, path: string): Promise<string | undefined> {
  if (!path.startsWith("/")) return undefined;
  const folders = [await $.session.cwd(), "/tmp", await $.env.get("TMPDIR"), await attachmentsDir($)];
  const source = await resolved($, path);
  for (const folder of folders) {
    const root = folder ? await resolved($, folder).catch(() => undefined) : undefined;
    if (root && source.startsWith(`${root.replace(/\/$/, "")}/`)) return undefined;
  }
  return source;
}

export const fileLines = ({ path, caption }: SharedFile) => [caption, `Attached file: ${path}`].filter(Boolean).join("\n");

export async function shareFile($: EngineInterface, path: string, caption: string, approved: ReadonlySet<string>): Promise<SharedFile> {
  if (!path.startsWith("/")) throw new Error("the path must be absolute");
  const entry = await $.fs.stat(path);
  if (entry.isLink) throw new Error("it is a link; share the file it points to");
  if (entry.kind !== "file") throw new Error("it is not a file");
  const source = await resolved($, path);
  const outside = await pathOutsideWork($, source);
  if (outside !== undefined && !approved.has(outside)) throw new Error("it is outside the project and temp folders and was not approved");
  const name = source.slice(source.lastIndexOf("/") + 1);
  if (SECRET_NAME.test(name)) throw new Error("its name suggests it holds secrets");
  const dot = name.lastIndexOf(".");
  const extension = name.slice(dot + 1).toLowerCase();
  const check = CHECKS.get(extension);
  if (dot < 1 || !check) throw new Error(`only these types can be shared: ${[...CHECKS.keys()].join(", ")}`);
  const { base64 } = await $.fs.read(source, { as: "bytes", offset: 0, length: HEAD_BYTES });
  if (!check(atob(base64))) throw new Error(`its content is not ${extension}`);
  const label = name.slice(0, dot).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, MAX_NAME) || "file";
  const unique = Math.floor(Math.random() * 1_000_000);
  const copy = `${await attachmentsDir($)}/${await $.clock.now()}-${unique}-${label}.${extension === "jpeg" ? "jpg" : extension}`;
  await $.fs.copy(source, copy);
  const { size, mtimeMs } = await $.fs.stat(copy);
  return { path: copy, caption: caption.replace(/\s+/g, " ").trim(), size, mtimeMs };
}
