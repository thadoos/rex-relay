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

const savedAt = (entry: { name: string; mtimeMs: number }) => (/^\d+-\d+[-.]/.test(entry.name) ? Number.parseInt(entry.name, 10) : entry.mtimeMs);

export const expired = (entries: readonly { name: string; kind: string; mtimeMs: number }[], now: number) =>
  entries.filter((entry) => entry.kind === "file" && now - savedAt(entry) > RETENTION_MS).map((entry) => entry.name);

export const isInFolder = (path: string, dir: string) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/");

export const isListedIn = (text: string, path: string) => text.split("\n").includes(`${LINE_PREFIX}${path}`);

export const withoutSentFiles = (text: string, files: readonly { path: string; caption?: string }[]) => {
  const lines = text.split("\n");
  let isRemoved = false;
  for (const { path, caption } of files) {
    const at = lines.lastIndexOf(`${LINE_PREFIX}${path}`);
    if (at === -1) continue;
    const above = caption ? caption.split("\n") : [];
    const isCaptioned = at >= above.length && above.every((line, index) => lines[at - above.length + index] === line);
    const start = isCaptioned ? at - above.length : at;
    lines.splice(start, at - start + 1);
    while (lines[start] === "" && (start === 0 || lines[start - 1] === "")) lines.splice(start, 1);
    isRemoved = true;
  }
  return isRemoved ? lines.join("\n").trimEnd() : text;
};

export const contextFor = (saved: readonly string[], failed: readonly string[]) => [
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
