import { expect, test } from "claude-code/testing";
import { contextFor, expired, fileNameFor, imagesIn, withoutAttachmentLines } from "../hooks/attachments";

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
  ];
  expect(expired(entries, 8 * DAY)).toEqual(["0-1.png"]);
});

test("images named in the folder are found once each", () => {
  const text = [
    `Attached file: ${DIR}/5-0.png`,
    `Attached file: ${DIR}/5-1.jpg`,
    `Attached file: ${DIR}/5-0.png`,
    `Attached file: ${DIR}/5-2.pdf`,
    `Attached file: ${DIR}/../5-3.png`,
    "Attached file: /tmp/5-4.png",
    `Attached file: ${DIR}/5-5.png and more`,
  ].join("\n");
  expect(imagesIn(text, DIR)).toEqual([`${DIR}/5-0.png`, `${DIR}/5-1.jpg`]);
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
