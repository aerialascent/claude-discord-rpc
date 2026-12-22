// Works out whether a session is busy and how many subagents it is running, from files Claude Code
// keeps for itself. They are not a documented format, so anything missing just means "unknown".
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './state.mjs';

const STALE_MS = 30 * 60_000;

export function readActivity({ transcript, pid }) {
  const claudeDir = path.resolve(transcript, '../../..'); // <claudeDir>/projects/<project>/<session>.jsonl
  const { status, statusUpdatedAt, startedAt = 0 } = readJson(path.join(claudeDir, 'sessions', `${pid}.json`)) ?? {};
  const statusMs = statusUpdatedAt && Math.max(0, Date.now() - statusUpdatedAt); // Time since it changed.
  const subagents = runningSubagents(transcript, startedAt);
  return { status, statusMs, subagents, working: subagents > 0 || (status !== undefined && status !== 'idle') };
}

// Sums up all sessions: how many are working, on how many subagents, and how long since one last was.
export function combine(sessions) {
  const working = sessions.filter((session) => session.working);
  const times = sessions.map((session) => session.statusMs).filter((ms) => ms !== undefined);
  return {
    threads: working.length,
    subagents: working.reduce((sum, session) => sum + session.subagents, 0),
    statusMs: times.length ? Math.min(...times) : undefined,
  };
}

function runningSubagents(transcript, startedAt) {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  // A subagent cut off when an earlier process ended is never marked finished, so skip old ones.
  const oldest = Math.max(startedAt, Date.now() - STALE_MS);
  let names = [];
  try {
    names = fs.readdirSync(dir, { recursive: true });
  } catch {}
  return names.filter((name) => {
    if (!name.endsWith('.meta.json')) return false;
    const meta = path.join(dir, name);
    try {
      if (fs.statSync(meta.replace(/\.meta\.json$/, '.jsonl')).mtimeMs < oldest) return false;
    } catch {
      return false;
    }
    return readJson(meta)?.finished !== true;
  }).length;
}
