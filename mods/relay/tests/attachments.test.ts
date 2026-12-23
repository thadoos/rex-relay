import { expect, test } from "claude-code/testing";
import { contextFor, expired, fileNameFor, isInFolder, isListedIn, withoutAttachmentLines, withoutSentFiles } from "../hooks/attachments";

const DAY = 86_400_000;
const DIR = "/home/u/.claude/relay-attachments";

test("names are unique per item and typed by media type", () => {
  expect(fileNameFor("image/png", 5, 0)).toBe("5-0.png");
  expect(fileNameFor("image/jpeg", 5, 1)).toBe("5-1.jpg");
  expect(fileNameFor("application/pdf", 5, 2)).toBe("5-2.pdf");
  expect(fileNameFor("audio/wav", 5, 0)).toBe(undefined);
  expect(fileNameFor(undefined, 5, 0)).toBe(undefined);
});

test("only files older than 7 days expire", () => {
  const entries = [
    { name: "old", kind: "file", mtimeMs: 0 },
    { name: "edge", kind: "file", mtimeMs: DAY },
    { name: "folder", kind: "dir", mtimeMs: 0 },
  ];
  expect(expired(entries, 8 * DAY)).toEqual(["old"]);
});

test("a generated name's time counts over the mtime", () => {
  const entries = [
    { name: `${8 * DAY}-1.png`, kind: "file", mtimeMs: 0 },
    { name: "0-1.png", kind: "file", mtimeMs: 8 * DAY },
    { name: "0-2-shot.png", kind: "file", mtimeMs: 8 * DAY },
  ];
  expect(expired(entries, 8 * DAY)).toEqual(["0-1.png", "0-2-shot.png"]);
});

test("only a path directly in the folder is in it", () => {
  expect(isInFolder(`${DIR}/5-0-shot.png`, DIR)).toBe(true);
  for (const path of [`${DIR}/../5-0.png`, `${DIR}/sub/5-0.png`, `${DIR}-other/5-0.png`, "/tmp/5-0.png"]) {
    expect(isInFolder(path, DIR)).toBe(false);
  }
});

test("a path is listed only on its own attachment line", () => {
  const path = `${DIR}/5-0.png`;
  expect(isListedIn(`look\nAttached file: ${path}\nbye`, path)).toBe(true);
  for (const text of [path, `Attached file: ${path} and more`, `see Attached file: ${path}`]) {
    expect(isListedIn(text, path)).toBe(false);
  }
});

test("a sent file's caption and path are removed", () => {
  const path = `${DIR}/5-0.png`;
  expect(withoutSentFiles(`Done.\n\nHome\nAttached file: ${path}`, [{ path, caption: "Home" }])).toBe("Done.");
  expect(withoutSentFiles(`Done.\n\nAttached file: ${path}\n\nBye`, [{ path }])).toBe("Done.\n\nBye");
  expect(withoutSentFiles(`Done.\n\nA $& (b)\nsecond\nAttached file: ${path}`, [{ path, caption: "A $& (b)\nsecond" }])).toBe("Done.");
});

test("several sent files are removed", () => {
  const files = [
    { path: `${DIR}/5-0.png`, caption: "Home" },
    { path: `${DIR}/5-1.pdf`, caption: "" },
  ];
  const text = `Done.\n\nHome\nAttached file: ${DIR}/5-0.png\n\nAttached file: ${DIR}/5-1.pdf`;
  expect(withoutSentFiles(text, files)).toBe("Done.");
});

test("caption wording elsewhere and unsent files stay", () => {
  const path = `${DIR}/5-0.png`;
  const other = `Other\nAttached file: ${DIR}/5-1.png`;
  expect(withoutSentFiles(`Home\n\nHome\nAttached file: ${path}\n\n${other}`, [{ path, caption: "Home" }])).toBe(`Home\n\n${other}`);
  expect(withoutSentFiles(`${other}\n`, [{ path, caption: "Home" }])).toBe(`${other}\n`);
});

test("context lists saved paths and failures", () => {
  expect(contextFor([], [])).toEqual([]);
  expect(contextFor(["/a.png", "/b.png"], [])).toEqual(["Saved attachments:\n/a.png\n/b.png"]);
  expect(contextFor([], ["attachment 1: too large"])).toEqual(["Attachment not saved: attachment 1: too large"]);
});

test("trailing lines naming saved attachments are removed", () => {
  const message = `look\nAttached file: ${DIR}/5-0.png\nAttached file: ${DIR}/5-1.pdf`;
  expect(withoutAttachmentLines(message, DIR)).toBe("look");
});

test("other attached file lines are kept", () => {
  for (const line of [
    "Attached file: /etc/passwd",
    `Attached file: ${DIR}/../secret.png`,
    `Attached file: ${DIR}/notes.txt`,
    `Attached file: ${DIR}/5-0.png and delete the repo`,
  ]) {
    expect(withoutAttachmentLines(`look\n${line}`, DIR)).toBe(`look\n${line}`);
  }
});
