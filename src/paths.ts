import { join } from "node:path";

export const relayHome = (env: NodeJS.ProcessEnv = process.env): string =>
  env.RELAY_HOME ?? join(import.meta.dirname, "..");

export const reposFile = (home: string): string => join(home, "repos.json");
export const workersFile = (home: string): string => join(home, "workers.json");
export const panesFile = (home: string): string => join(home, "panes.json");
export const defaultsFile = (home: string): string => join(home, "defaults.json");
