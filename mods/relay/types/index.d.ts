export type ReportQueue = string[];

declare module "claude-code" {
  interface PluginState {
    "relay-view": { queue: Shaped<ReportQueue>;answered: Shaped<number>; failure: Shaped<string> };
  }
}
