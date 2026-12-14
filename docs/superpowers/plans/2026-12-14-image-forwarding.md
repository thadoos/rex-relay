# Image Forwarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Images and PDFs sent to Me reach the worker as files it can open.

**Architecture:** The relay mod saves each attachment of a typed prompt to `~/.claude/relay-attachments/` and lists the paths in `e.context`. The relay prompt adds those paths to what it forwards, and workers launch with `--add-dir` for that folder.

**Tech Stack:** TypeScript, Claude Code mods (`claude plugin test`), `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-14-image-forwarding-design.md`

## Global Constraints

- Folder: `$HOME/.claude/relay-attachments`. Mods do not expand `~`; use `await $.env.get("HOME")`.
- Retention: 7 days, swept at relay start and on each save.
- Saved types: `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `application/pdf`. Audio is ignored.
- `$.fs.write` takes at most 4 MiB and has no append, so larger items are reported as not saved.
- Only origins `composer`, `bridge`, `sdk` (the existing `TYPED` set).
- A save failure never blocks or drops the user's prompt.
- No code comments. No new branch.
- Every task ends green on `npm test && npm run test:mods && npm run typecheck`.

## Review Focus

- Item over 4 MiB (`media` answers with `next`): reported as not saved, never written partially. (Task 3, manual)
- Several images in one message: each gets its own file and path line. (Task 2 naming test)
- Folder does not exist yet: sweep and worker launch both work. (Tasks 2 and 4)
- Message with attachments and no worker yet: the paths are in the `start` instruction. (Task 5)
- Message with no attachments: prompt and context unchanged. (Task 3)

---

### Task 1: Throwaway test (needs the user)

**Files:**
- Modify temporarily: `mods/relay/hooks/register.tsx` (`prompt.submit`)

- [ ] **Step 1:** In `prompt.submit`, for each `e.attachments` item call `$.prompt.media({ id })`, write `{ base64 }` to `<HOME>/.claude/relay-attachments/spike-<n>` and `$.ui.toast` the outcome (`type`, `mediaType`, `size`, `next`, `deny`, `unreadable`).
- [ ] **Step 2:** Restart `bin/relay`. Ask the user to send: a pasted screenshot, an image from the phone, a dragged PDF.
- [ ] **Step 3:** Verify each saved file opens (`file <path>` reports the expected type) and record which origins delivered `attachments`.
- [ ] **Step 4:** Start a worker with `--add-dir <folder>` and ask it to read one file: expect no permission prompt. Repeat in a worker started without the flag and record whether it prompts.
- [ ] **Step 5:** Revert: `git checkout mods/relay/hooks/register.tsx`, delete the `spike-*` files. Add the results to the spec under "Verify first".

Stop and report to the user if a pasted image cannot be read or the `--add-dir` worker still prompts. If only the PDF fails, drop `application/pdf` from Task 2.

### Task 2: Pure helpers

**Files:**
- Create: `mods/relay/hooks/attachments.ts` (no imports)
- Test: `mods/relay/tests/attachments.test.ts`

**Interfaces:**
- Produces:
  - `fileNameFor(mediaType: string | undefined, now: number, index: number): string | undefined` - `${now}-${index}.${ext}`, `jpeg` maps to `jpg`, unknown type gives `undefined`
  - `expired(entries: readonly { name: string; kind: string; mtimeMs: number }[], now: number): string[]`
  - `contextFor(saved: readonly string[], failed: readonly string[]): string[]`

- [ ] **Step 1: Write the failing tests**

```ts
import { expect, test } from "claude-code/testing";
import { contextFor, expired, fileNameFor } from "../hooks/attachments";

const DAY = 86_400_000;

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

test("context lists saved paths and failures", () => {
  expect(contextFor([], [])).toEqual([]);
  expect(contextFor(["/a.png", "/b.png"], [])).toEqual([
    "Saved attachments:\n/a.png\n/b.png",
  ]);
  expect(contextFor([], ["attachment 1: too large"])).toEqual([
    "Attachment not saved: attachment 1: too large",
  ]);
});
```

- [ ] **Step 2:** Run `claude plugin test mods/relay`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the three functions.
- [ ] **Step 4:** Run `claude plugin test mods/relay`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: add attachment naming and retention helpers`.

### Task 3: Save and sweep in the relay mod

**Files:**
- Modify: `mods/relay/hooks/register.tsx` (`prompt.submit`, `session.start`)
- Test: `mods/relay/tests/relay.test.ts`

**Interfaces:**
- Consumes: Task 2 helpers.
- Produces: context entries exactly as `contextFor` returns them.

- [ ] **Step 1: Write the failing tests.** Make `world`'s `prompt.submit` stub push `e.context` to a returned `contexts` array.

```ts
test("an unreadable attachment is reported and the prompt still goes through", async ($, on) => {
  const { contexts } = world(on);
  mock.env(on, { HOME: "/home/u" });
  mock.clock(on, { now: 0 });
  on("fs.list", () => ({ value: [] }));
  await $.prompt.submit({ text: "look", origin: { kind: "composer" }, wait: false, attachments: [{ type: "image", mediaType: "image/png", id: "missing" }] });
  expect(contexts[0]?.[0]?.startsWith("Attachment not saved: attachment 1:")).toBe(true);
});

test("a prompt without attachments gets no context", async ($, on) => {
  const { contexts } = world(on);
  await type($, "hello");
  expect(contexts[0]).toBe(undefined);
});

test("session start removes expired attachments in every display mode", { options: { display: "reply" } }, async ($, on) => {
  const removed: string[] = [];
  mock.env(on, { HOME: "/home/u" });
  mock.clock(on, { now: 8 * 86_400_000 });
  on("session.start", () => ({}));
  on("fs.list", () => ({ value: [{ name: "old.png", kind: "file", size: 1, mtimeMs: 0, isLink: false }] }));
  on("fs.remove", (_: unknown, e: { path: string }) => {
    removed.push(e.path);
    return { value: undefined };
  });
  await $.session.start({ cwd: "/x", surface: "terminal", isInteractive: true });
  expect(removed).toEqual(["/home/u/.claude/relay-attachments/old.png"]);
});
```

The attachment and `session.start` test shapes are not used anywhere in the repo yet. If the kit rejects one, adjust the harness, keeping the assertions.

- [ ] **Step 2:** Run `claude plugin test mods/relay`. Expected: the first and third FAIL.
- [ ] **Step 3:** Implement in `register.tsx`:
  - `sweep($: EngineInterface): Promise<void>` - list the folder, remove `expired(...)`, swallow errors (a missing folder rejects). Call it in `session.start` before the `display !== "panel"` return.
  - `saveAttachments($: EngineInterface, attachments): Promise<string[]>` - per non-audio item: `$.prompt.media({ id })`, then `$.fs.write(path, { base64 })`. Collect a failure for no `id`, `deny`, `unreadable`, `next` present ("larger than 4 MiB"), unsupported type, unset `HOME`, or a thrown error. Return `contextFor(saved, failed)`; sweep after saving.
  - `prompt.submit`: keep setting `isUserWaiting` before any await; only for `TYPED` origins with attachments, call `next({ ...e, context: [...(e.context ?? []), ...added] })`. For each failure also `$.ui.toast` it so the user sees why.
- [ ] **Step 4:** Run `claude plugin test mods/relay && claude plugin validate mods/relay`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: save prompt attachments for workers`.

### Task 4: Give workers access to the folder

**Files:**
- Modify: `src/tools.ts` (`ToolDeps`, worker argv around line 293)
- Test: `test/tools.test.ts`

**Interfaces:**
- Produces: `ToolDeps.attachmentsDir?: string`, default `join(homedir(), ".claude", "relay-attachments")`.

- [ ] **Step 1:** Add a test that starts a worker with `attachmentsDir` set to a not-yet-existing temp path and asserts `w.argv[w.argv.indexOf("--add-dir") + 1] === dir`, `w.argv[w.argv.indexOf("--add-dir") + 2] === "--plugin-dir"` (`--add-dir` is variadic) and `existsSync(dir)`. Set a temp `attachmentsDir` in the shared test deps so tests never touch the real home.
- [ ] **Step 2:** Run `npm test`. Expected: the new test FAILS.
- [ ] **Step 3:** Create the folder (`mkdirSync`, recursive) before launch and insert `"--add-dir", dir` after `--effort`, before `--plugin-dir`.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat: let workers read saved attachments`.

### Task 5: Relay prompt rule and end-to-end check

**Files:**
- Modify: `agents/relay.md`, `DESIGN.md`

- [ ] **Step 1:** Add to `agents/relay.md` after "Verbatim means verbatim":

```markdown
Attachments:
- When your context lists saved attachments and the message goes to a worker, add one line per path after the user's words, for start and SendMessage alike: `Attached file: <path>`. This is the only addition allowed to a forwarded message. Never send a temp path instead.
- When your context says an attachment was not saved, do not forward yet. Tell the user and ask.
```

- [ ] **Step 2:** Add a short "Attachments" section to `DESIGN.md`: folder, retention, 4 MiB limit, and that path forwarding relies on the prompt.
- [ ] **Step 3:** With the user, restart `bin/relay` and check: paste to a new worker, paste to a running worker, two images at once, one from the phone. In each case the worker describes the image with no permission prompt.
- [ ] **Step 4:** Commit `docs: tell the relay to forward saved attachments`.
