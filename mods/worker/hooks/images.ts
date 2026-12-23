import type { EngineInterface } from "claude-code";

export type SharedImage = { path: string; caption: string };

const SIGNATURE_BYTES = 12;
const SIGNATURES: [RegExp, string][] = [
  [/^iVBORw0KGgo/, "png"],
  [/^\/9j[/]/, "jpg"],
  [/^R0lGOD/, "gif"],
  [/^UklGR.*RUJQ$/, "webp"],
];

export const extensionFor = (signature: string) => SIGNATURES.find(([pattern]) => pattern.test(signature))?.[1];

export const imageLines = ({ path, caption }: SharedImage) => [caption, `Attached file: ${path}`].filter(Boolean).join("\n");

export async function shareImage($: EngineInterface, path: string, caption: string): Promise<SharedImage> {
  if (!path.startsWith("/")) throw new Error("the path must be absolute");
  const source = (await $.fs.stat(path, { resolve: true })).realPath ?? path;
  if ((await $.fs.stat(source)).kind !== "file") throw new Error("it is not a file");
  const { base64 } = await $.fs.read(source, { as: "bytes", offset: 0, length: SIGNATURE_BYTES });
  const extension = extensionFor(base64);
  if (!extension) throw new Error("it is not a PNG, JPEG, GIF or WebP image");
  const unique = Math.floor(Math.random() * 1_000_000);
  const copy = `${await $.env.get("HOME")}/.claude/relay-attachments/${await $.clock.now()}-${unique}.${extension}`;
  await $.fs.copy(source, copy);
  return { path: copy, caption: caption.replace(/\s+/g, " ").trim() };
}
