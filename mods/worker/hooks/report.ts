export const TITLE_WORDS = 9;
const DETAIL_LIMIT = 2000;
const PROMPT_LIMIT = 4000;

export const TITLE_RULES = [
  "You name the task a coding session is working on.",
  "You get the current title and the user's latest message.",
  "Reply KEEP if the message continues, answers, corrects or follows up on the current task.",
  "Short requests such as a check, a commit, a reply or a question about the work are follow-ups. When unsure, reply KEEP.",
  `Reply NEW: <title> only if the user clearly asks for a different task or there is no current title. The title has at most ${TITLE_WORDS} words.`,
  "Reply with nothing else.",
].join(" ");

export const titleRequest = (previous: string | undefined, prompt: string) =>
  `Current title: ${previous ?? "(none)"}\n\nLatest message:\n${prompt.slice(0, PROMPT_LIMIT)}`;

export const shortTitle = (text: string) =>
  text
    .replace(/[\s\p{Cc}*[\]`]+/gu, " ")
    .trim()
    .split(" ")
    .slice(0, TITLE_WORDS)
    .join(" ");

export function parseTitle(reply: string): string | null {
  const title = /^\s*NEW:\s*(.+)/.exec(reply)?.[1];
  return title ? shortTitle(title) || null : null;
}

export function unwrapPeer(text: string): { body: string; from?: string; name?: string } {
  const match = /^<cross-session-message\b([^>]*)>\n([\s\S]*)\n<\/cross-session-message>$/.exec(text);
  const [, attributes, body] = match ?? [];
  if (attributes === undefined || body === undefined) return { body: text };
  const attribute = (key: string) => new RegExp(`\\s${key}="([^"]*)"`).exec(attributes)?.[1];
  return { body, from: attribute("from"), name: attribute("from-name") };
}

export const header = (worker: string, title: string | undefined) => `## [${worker}]${title ? ` ${title}` : ""}`;

export function formatReport(worker: string, title: string | undefined, parts: string[]): string {
  return [header(worker, title), ...parts.filter((part) => part.trim() !== "")].join("\n\n");
}

export function turnParts(worker: string, end: { reason: string; answer: string; detail?: string }, blocks: string[]): string[] {
  const texts = blocks.filter((block) => block.trim() !== "");
  if (end.answer.trim() !== "" && !texts.includes(end.answer)) texts.push(end.answer);
  if (end.reason === "aborted") return [`_Interrupted in tab ${worker}._`, ...texts];
  if (end.reason === "error") return [`_The turn failed with an API error. Check tab ${worker}._`, end.detail ?? "", ...texts];
  if (end.reason === "refusal") return [`_The model refused this turn. ${end.detail ?? ""}_`, ...texts];
  return texts.length ? texts : [`_The turn ended without a reply. Check tab ${worker}._`];
}

type Question = { question?: string; options?: { label?: string }[] };

export function askDetail(tool: string, input: unknown): string {
  const fields = (input ?? {}) as { command?: string; plan?: string; questions?: Question[] };
  if (tool === "AskUserQuestion" && fields.questions) {
    return fields.questions
      .map((q) => [q.question, ...(q.options ?? []).map((o) => `- ${o.label}`)].join("\n"))
      .join("\n\n");
  }
  if (tool === "ExitPlanMode" && fields.plan) return fields.plan;
  const text = tool === "Bash" && fields.command ? fields.command : JSON.stringify(input);
  return `${tool}:\n\n\`\`\`\n${String(text).slice(0, DETAIL_LIMIT)}\n\`\`\``;
}
