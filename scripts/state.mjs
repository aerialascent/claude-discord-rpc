// Files shared by the hook and the presence process, all inside the plugin's data folder.
import fs from 'node:fs';
import path from 'node:path';

const LOCK_FRESH_MS = 20_000;
const lockPath = (dataDir) => path.join(dataDir, 'daemon.lock');

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The running process rewrites its lock on every tick, so an old lock means it is gone, even if
// another program has its process ID by now.
export function lockIsFresh(dataDir) {
  try {
    const fresh = Date.now() - fs.statSync(lockPath(dataDir)).mtimeMs < LOCK_FRESH_MS;
    return fresh && isRunning(readJson(lockPath(dataDir))?.pid);
  } catch {
    return false;
  }
}

export const takeLock = (dataDir) => writeJson(lockPath(dataDir), { pid: process.pid });
export const ownsLock = (dataDir) => readJson(lockPath(dataDir))?.pid === process.pid;
export const dropLock = (dataDir) => fs.rmSync(lockPath(dataDir), { force: true });

export function readSessions(dataDir) {
  const dir = path.join(dataDir, 'sessions');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {}
  return names
    .map((name) => ({ file: path.join(dir, name), ...readJson(path.join(dir, name)) }))
    .filter((session) => session.transcript);
}
