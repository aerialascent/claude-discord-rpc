// Records the session that fired the hook, then makes sure the presence process is running.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readActivity } from './activity.mjs';
import { lockIsFresh, readJson, writeJson } from './state.mjs';

// T3 Code closes Claude two minutes after each reply and reopens it for the next message. A thread
// there counts as open for as long as T3 Code itself, Claude's parent process, is running.
function t3CodePid(claudePid) {
  if (process.env.CLAUDE_CODE_ENTRYPOINT !== 't3-code') return undefined;
  try {
    const parent = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(claudePid)], { encoding: 'utf8' }));
    return parent > 1 ? parent : undefined;
  } catch {
    return undefined;
  }
}

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const dataDir = process.env.CLAUDE_PLUGIN_DATA;
const clientId = (process.env.CLAUDE_PLUGIN_OPTION_CLIENT_ID ?? '').trim();

if (dataDir && !input.agent_id && /^[\w-]+$/.test(input.session_id ?? '')) {
  const file = path.join(dataDir, 'sessions', `${input.session_id}.json`);
  const pid = Number(process.env.CLAUDE_PID) || process.ppid;

  if (input.hook_event_name === 'SessionEnd') {
    const session = readJson(file);
    if (!session?.host) fs.rmSync(file, { force: true });
    else if (session.pid === pid) {
      const { status, statusMs } = readActivity(session);
      writeJson(file, { ...session, idleSince: Date.now() - (status === 'idle' ? statusMs ?? 0 : 0) });
    }
  } else if (/^\d{17,20}$/.test(clientId)) {
    const now = Date.now();
    const session = { startedAt: now, promptedAt: 0, ...readJson(file) };
    if (input.hook_event_name === 'UserPromptSubmit') session.promptedAt = now;
    writeJson(file, {
      ...session,
      transcript: input.transcript_path,
      pid,
      host: t3CodePid(pid),
      idleSince: undefined,
      model: input.model ?? session.model,
      tokenCount: process.env.CLAUDE_PLUGIN_OPTION_TOKEN_COUNT || 'session',
      clientId,
    });

    if (!lockIsFresh(dataDir)) {
      const daemon = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.mjs');
      // T3 Code kills whatever carries this mark when it closes the thread that started it. The
      // presence process serves every session, and exits by itself once none is left.
      const { T3CODE_CLAUDE_CLI, ...env } = process.env;
      spawn(process.execPath, [daemon, dataDir], { detached: true, stdio: 'ignore', env }).unref();
    }
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'daemon.log'),
      `${new Date().toISOString()} The client_id option must be a Discord application ID (17 to 20 digits)\n`,
    );
  }
}
