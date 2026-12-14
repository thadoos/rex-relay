import { loadStore, saveStore } from "./store.ts";

export type OpenedPane = {
  session: string;
  blockId: string;
  cwd: string;
  repo?: string;
  command?: string;
};
export type OpenedPanes = Record<string, OpenedPane>;

export const loadPanes = (file: string): OpenedPanes => loadStore<OpenedPane>(file, "forget the panes the relay opened");
export const savePanes = (file: string, panes: OpenedPanes): void => saveStore(file, panes);
