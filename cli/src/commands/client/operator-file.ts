import fs from "node:fs";
import path from "node:path";
import { parse } from "dotenv";
import { updateEnvFileContents, writeEnvFileAtomicallyIfChanged } from "@paperclipai/shared/env-file";
import { resolvePaperclipEnvFile } from "../../config/env.js";

export type OperatorFile = { config?: string; operatorEnv?: string };

export function operatorFile<T extends object>(
  opts: OperatorFile,
  patch: Record<string, string>,
  settings: (entries: Record<string, string>) => T,
) {
  if (opts.operatorEnv !== undefined && !opts.operatorEnv.trim()) throw new Error("Expected an environment file path");
  if (opts.operatorEnv && opts.config) throw new Error("Choose either --operator-env or --config");
  const file = opts.operatorEnv ? path.resolve(opts.operatorEnv) : resolvePaperclipEnvFile(opts.config);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Expected a regular environment file");
  const before = stat ? fs.readFileSync(file, "utf8") : null;
  const current = parse(before ?? "");
  let changed = false;
  if (Object.keys(patch).length) {
    const expected = { ...current, ...patch };
    settings(expected);
    const next = updateEnvFileContents(before ?? "", patch, { valueEncoding: "minimal" });
    const actual = parse(next);
    if (Object.keys(actual).length !== Object.keys(expected).length ||
        Object.entries(expected).some(([key, value]) => actual[key] !== value)) {
      throw new Error("Cannot safely update this environment file");
    }
    changed = writeEnvFileAtomicallyIfChanged(file, before, next);
  }
  const saved = settings(changed ? parse(fs.readFileSync(file, "utf8")) : current);
  return { file, changed, restartRequired: changed, ...saved };
}
