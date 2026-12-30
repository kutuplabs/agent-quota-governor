import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';

/** Is a command on PATH? Looks the file up directly, so nothing is started. */
export function onPath(name, env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const dirs = String((win ? env.Path ?? env.PATH : env.PATH) || '').split(win ? ';' : ':').filter(Boolean);
  const exts = win ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  return dirs.some((dir) => exts.some((ext) => {
    const file = path.join(dir.replace(/^"|"$/g, ''), name + ext);
    try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
  }));
}

/** A provider is missing when it starts `claude` or `codex` by name and that CLI is not installed. Custom commands are left alone. */
export const isMissing = (provider, find = onPath) => ['claude', 'codex'].includes(provider.command?.[0]) && !find(provider.command[0]);
