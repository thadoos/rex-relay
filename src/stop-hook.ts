import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

type Entry = { type?: string; isMeta?: boolean; message?: { content?: unknown } };
type Block = { type?: string; name?: string; input?: { to?: unknown } };
export type StopInput = { transcript_path?: string; stop_hook_active?: boolean };
export type Decision = { decision: "block"; reason: string };

const blocks = (e: Entry): Block[] => (Array.isArray(e.message?.content) ? (e.message.content as Block[]) : []);

const isPrompt = (e: Entry): boolean => {
  if (e.type !== "user" || e.isMeta) return false;
  if (typeof e.message?.content === "string") return true;
  const content = blocks(e);
  return content.length > 0 && content.every((b) => b.type !== "tool_result");
};

export function reportedThisTurn(entries: Entry[], relay: string): boolean {
  let start = 0;
  entries.forEach((e, i) => {
    if (isPrompt(e)) start = i;
  });
  return entries
    .slice(start)
    .some((e) => e.type === "assistant" && blocks(e).some((b) => b.type === "tool_use" && b.name === "SendMessage" && b.input?.to === relay));
}

export function stopDecision(input: StopInput, entries: Entry[], relay: string): Decision | null {
  if (input.stop_hook_active || reportedThisTurn(entries, relay)) return null;
  return {
    decision: "block",
    reason: [
      `You were started by the relay session named ${relay}, and the user reads your work there, not in this tab.`,
      `Before you stop, send your result to it with SendMessage (to: "${relay}"); load SendMessage with ToolSearch first if it is not loaded.`,
      "Say what you did or found, what is left, and any question or approval you need from the user. Then stop.",
    ].join(" "),
  };
}

function readEntries(path?: string): Entry[] {
  if (!path) return [];
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Entry];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const relay = process.argv[2] ?? "me";
  const input = JSON.parse(readFileSync(0, "utf8") || "{}") as StopInput;
  const decision = stopDecision(input, readEntries(input.transcript_path), relay);
  if (decision) process.stdout.write(JSON.stringify(decision));
}
