export const RETENTION_MS = 7 * 86_400_000;

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

const LINE_PREFIX = "Attached file: ";
const SAVED_NAME = new RegExp(`^\\d+-\\d+\\.(${Object.values(EXTENSIONS).join("|")})$`);

export const attachmentsDir = (home: string) => `${home}/.claude/relay-attachments`;

export const fileNameFor = (mediaType: string | undefined, now: number, index: number) => {
  const extension = mediaType === undefined ? undefined : EXTENSIONS[mediaType];
  return extension === undefined ? undefined : `${now}-${index}.${extension}`;
};

const savedAt = (entry: { name: string; mtimeMs: number }) => (SAVED_NAME.test(entry.name) ? Number.parseInt(entry.name, 10) : entry.mtimeMs);

export const expired = (entries: readonly { name: string; kind: string; mtimeMs: number }[], now: number) =>
  entries.filter((entry) => entry.kind === "file" && now - savedAt(entry) > RETENTION_MS).map((entry) => entry.name);

const IMAGE_NAME = /^\d+-\d+\.(png|jpg|gif|webp)$/;

export const imagesIn = (text: string, dir: string) => {
  const prefix = `${LINE_PREFIX}${dir}/`;
  const named = text.split("\n").filter((line) => line.startsWith(prefix) && IMAGE_NAME.test(line.slice(prefix.length)));
  return [...new Set(named.map((line) => line.slice(LINE_PREFIX.length)))];
};

export const captionOf = (text: string, path: string) => {
  const lines = text.split("\n");
  return lines[lines.indexOf(`${LINE_PREFIX}${path}`) - 1]?.trim() ?? "";
};

export const contextFor =(saved: readonly string[], failed: readonly string[]) => [
  ...(saved.length > 0 ? [`Saved attachments:\n${saved.join("\n")}`] : []),
  ...failed.map((reason) => `Attachment not saved: ${reason}`),
];

export const withoutAttachmentLines = (message: string, dir: string) => {
  const prefix = `${LINE_PREFIX}${dir}/`;
  const lines = message.trim().split("\n");
  const isSavedLine = (line: string) => line.startsWith(prefix) && SAVED_NAME.test(line.slice(prefix.length));
  while (lines.length > 0 && isSavedLine(lines[lines.length - 1] ?? "")) lines.pop();
  return lines.join("\n").trim();
};
