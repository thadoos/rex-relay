export type ReportState = "needs-you" | "waiting" | "failed" | "done";
export type SharedFile = { path: string; caption: string; size: number; mtimeMs: number };
export type Report = { id: string; at: number; title: string; body: string; state: ReportState; summary: string; resolved: boolean; files: SharedFile[] };
export type Note = { address: string; seen: string[] };
export type Worker = Note & { name: string; working: boolean; reports: Report[] };
export type Status = "needs-you" | "failed" | "working" | "done" | "quiet";
export type Row = { name: string; status: Status; summary: string };
export type View = { screen: "board" | "worker" | "catchup"; worker: string; report: string; section: number; showAll: boolean; history: boolean };
export type CatchUp = { at: number; sections: { worker: string; text: string }[] };

declare module "claude-code" {
  interface McpToolInputs {
    "mcp__relay-view__open_reports": { worker?: string };
    "mcp__relay-view__shared_files": { worker?: string };
    "mcp__relay-view__show_catch_up": { sections: CatchUp["sections"] };
    "mcp__relay-view__clear_reports": { worker: string };
  }
  interface PluginState {
    "relay-view": { board: Shaped<Worker[]>; view: Shaped<View>; catchUp: Shaped<CatchUp>; answered: Shaped<number>; failure: Shaped<string> };
  }
}
