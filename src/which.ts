import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function resolveOnPath(bin: string, path: string): string {
  if (bin.includes("/")) return bin;
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, bin);
    if (executable(candidate)) return candidate;
  }
  throw new Error(`${bin} not found on PATH (${path}). Set RELAY_CLAUDE to its full path.`);
}
