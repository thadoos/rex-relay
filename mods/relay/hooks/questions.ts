const MARKER = /^\[relay question ([0-9a-f-]{36})\]/;

export function firstText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return firstText(value[0]);
  if (typeof value !== "object" || value === null) return undefined;
  const { content, text } = value as { content?: unknown; text?: unknown };
  return typeof text === "string" ? text : firstText(content);
}

export const questionId = (text: string | undefined) => MARKER.exec(text ?? "")?.[1];
