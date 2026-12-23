// Records the session that fired the hook, then makes sure the presence process is running.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readActivity } from './activity.mjs';
import { lockIsFresh, readJson, remove, writeJson } from './state.mjs';

const WINDOWS = process.platform === 'win32';
const IN_T3_CODE = process.env.CLAUDE_CODE_ENTRYPOINT === 't3-code';

const run = (command, args, env) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 12_000,
    windowsHide: true,
  });
const powershell = (script, env) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], env);

// T3 Code closes Claude two minutes after each reply and reopens it for the next message. A thread
// there counts as open for as long as T3 Code itself, Claude's parent process, is running.
function t3CodePid(claudePid) {
  if (!IN_T3_CODE) return undefined;
  try {
    const parent = Number(
      WINDOWS
        ? powershell(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${claudePid}').ParentProcessId`)
        : run('ps', ['-o', 'ppid=', '-p', String(claudePid)]),
    );
    return parent > 1 ? parent : undefined;
  } catch {
    return undefined;
  }
}

// T3 Code also stops everything a thread started when it closes Claude. The presence process serves
// every session, and exits by itself once none is left, so it has to be started apart from the thread.
function startDaemon(daemon) {
  const args = [daemon, path.resolve(dataDir), process.env.DISCORD_PRESENCE_TICK_MS ?? ''];
  if (WINDOWS) {
    // T3 Code ends the whole Windows job that Claude is in, and what PowerShell runs can keep the hook's
    // output open, so that it never seems to finish. Neither applies to what WMI starts.
    try {
      powershell(
        `$hidden = New-CimInstance Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 };
        $start = @{ CommandLine = $env:DISCORD_PRESENCE_COMMAND; ProcessStartupInformation = $hidden };
        exit (Invoke-CimMethod Win32_Process -MethodName Create -Arguments $start).ReturnValue`,
        { DISCORD_PRESENCE_COMMAND: [process.execPath, ...args].map((part) => `"${part}"`).join(' ') },
      );
      return;
    } catch {} // Not allowed on this computer, so start it the usual way.
  }
  const { T3CODE_CLAUDE_CLI, ...env } = process.env; // Elsewhere, whatever carries this mark is stopped.
  // In the home folder, because Windows does not let anyone delete a folder that a program runs in.
  spawn(process.execPath, args, { cwd: os.homedir(), detached: true, env, stdio: 'ignore', windowsHide: true }).unref();
}

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const dataDir = process.env.CLAUDE_PLUGIN_DATA;
const clientId = (process.env.CLAUDE_PLUGIN_OPTION_CLIENT_ID ?? '').trim();

if (dataDir && !input.agent_id && /^[\w-]+$/.test(input.session_id ?? '')) {
  const file = path.join(dataDir, 'sessions', `${input.session_id}.json`);
  const pid = Number(process.env.CLAUDE_PID) || process.ppid;

  if (input.hook_event_name === 'SessionEnd') {
    const session = readJson(file);
    if (!session?.host) remove(file);
    else if (session.pid === pid) {
      const { status, statusMs } = readActivity(session);
      writeJson(file, { ...session, idleSince: Date.now() - (status === 'idle' ? statusMs ?? 0 : 0) });
    }
  } else if (/^\d{17,20}$/.test(clientId)) {
    const now = Date.now();
    const known = readJson(file);
    const host = known?.host && known.pid === pid ? known.host : t3CodePid(pid);
    // Read again, because that can take a second and another hook may have written to it since.
    const session = { startedAt: now, promptedAt: 0, ...readJson(file) };
    if (input.hook_event_name === 'UserPromptSubmit') session.promptedAt = now;
    writeJson(file, {
      ...session,
      transcript: input.transcript_path,
      pid,
      host,
      idleSince: undefined,
      model: input.model ?? session.model,
      tokenCount: process.env.CLAUDE_PLUGIN_OPTION_TOKEN_COUNT || 'session',
      clientId,
    });

    if (!lockIsFresh(dataDir)) {
      startDaemon(path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.mjs'));
    }
  } else {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'daemon.log'),
      `${new Date().toISOString()} The client_id option must be a Discord application ID (17 to 20 digits)\n`,
    );
  }
}
