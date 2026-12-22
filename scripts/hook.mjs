// Records the session that fired the hook, then makes sure the presence process is running.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lockIsFresh, readJson, writeJson } from './state.mjs';

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const dataDir = process.env.CLAUDE_PLUGIN_DATA;
const clientId = (process.env.CLAUDE_PLUGIN_OPTION_CLIENT_ID ?? '').trim();

if (dataDir && !input.agent_id && /^[\w-]+$/.test(input.session_id ?? '')) {
  const file = path.join(dataDir, 'sessions', `${input.session_id}.json`);

  if (input.hook_event_name === 'SessionEnd') {
    fs.rmSync(file, { force: true });
  } else if (/^\d{17,20}$/.test(clientId)) {
    const now = Date.now();
    const session = { startedAt: now, promptedAt: 0, ...readJson(file) };
    if (input.hook_event_name === 'UserPromptSubmit') session.promptedAt = now;
    writeJson(file, {
      ...session,
      transcript: input.transcript_path,
      pid: Number(process.env.CLAUDE_PID) || process.ppid,
      model: input.model ?? session.model,
      tokenCount: process.env.CLAUDE_PLUGIN_OPTION_TOKEN_COUNT || 'session',
      clientId,
    });

    if (!lockIsFresh(dataDir)) {
      const daemon = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.mjs');
      spawn(process.execPath, [daemon, dataDir], { detached: true, stdio: 'ignore' }).unref();
    }
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'daemon.log'),
      `${new Date().toISOString()} The client_id option must be a Discord application ID (17 to 20 digits)\n`,
    );
  }
}
