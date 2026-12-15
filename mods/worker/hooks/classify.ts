import { shortTitle } from "./report";

export const SUMMARY_WORDS = 8;
const SAID_LIMIT = 2000;
const REPLY_LIMIT = 6000;
const OPEN_LIMIT = 500;

export type Verdict = { state: "needs-you" | "done"; summary: string; resolved: string[] };
export type OpenQuestion = { id: string; summary: string; body: string };

export const CLASSIFY_RULES = [
  "You label a coding session's latest reply for a status board.",
  "You get the open questions from earlier replies, what the user has said since, and the latest reply.",
  'Answer with only JSON: {"state":"needs-you"|"done","summary":"...","resolved":["id"]}.',
  "state is needs-you if the reply asks the user anything, offers a choice, awaits approval or is blocked on them. It is done only when nothing is expected from the user. When unsure, needs-you.",
  `summary says what the reply is about, or what is asked, in at most ${SUMMARY_WORDS} words.`,
  "resolved lists the ids of open questions that the user's words answered or made irrelevant. Leave out any the user did not address. When unsure, leave it out.",
].join(" ");

export const shortSummary = (text: string) => shortTitle(text).split(" ").slice(0, SUMMARY_WORDS).join(" ");

export const classifyRequest = (open: OpenQuestion[], said: string[], reply: string) =>
  [
    "Open questions:",
    open.map((q) => `- id ${q.id}: ${q.summary}\n${q.body.slice(-OPEN_LIMIT)}`).join("\n") || "(none)",
    "",
    "The user said:",
    said.join("\n\n").slice(-SAID_LIMIT) || "(nothing)",
    "",
    "Latest reply:",
    reply.slice(-REPLY_LIMIT),
  ].join("\n");

export function parseVerdict(text: string, openIds: string[]): Verdict | null {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) return null;
  try {
    const value = JSON.parse(json) as { state?: unknown; summary?: unknown; resolved?: unknown };
    if (value.state !== "needs-you" && value.state !== "done") return null;
    const resolved = Array.isArray(value.resolved) ? value.resolved.filter((id): id is string => openIds.includes(id as string)) : [];
    return { state: value.state, summary: shortSummary(typeof value.summary === "string" ? value.summary : ""), resolved };
  } catch {
    return null;
  }
}
