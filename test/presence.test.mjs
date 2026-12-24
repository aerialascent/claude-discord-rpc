import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { combine, readActivity } from '../scripts/activity.mjs';
import { SessionUsage, countTokens, modelName, presenceText, stateText, tokenText } from '../scripts/usage.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const HOOK = path.join(ROOT, 'scripts/hook.sh');
const WINDOWS = process.platform === 'win32';
// Claude Code runs hooks in Git Bash on Windows, or in PowerShell without it. HOOK_SHELL=sh tests the
// first, and HOOK_SHELL=pwsh tests PowerShell 7 instead of the one that comes with Windows.
const HOOK_SHELL = process.env.HOOK_SHELL || (WINDOWS ? 'powershell' : 'sh');
const CLIENT_ID = '123456789012345678';
// Laid out like ~/.claude, with room for the transcripts and session files.
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-'));
  fs.mkdirSync(path.join(dir, 'projects', 'p'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sessions'));
  return dir;
}
const transcriptOf = (dir, session) => path.join(dir, 'projects', 'p', `${session}.jsonl`);
const setStatus = (dir, pid, status) =>
  fs.writeFileSync(
    path.join(dir, 'sessions', `${pid}.json`),
    JSON.stringify({ status, statusUpdatedAt: Date.now() - 58_000, startedAt: Date.now() - 60_000 }),
  );
function setSubagent(dir, session, id, finished) {
  const subagents = path.join(dir, 'projects', 'p', session, 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.appendFileSync(path.join(subagents, `agent-${id}.jsonl`), '');
  fs.writeFileSync(path.join(subagents, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'Explore', ...(finished && { finished }) }));
  return path.join(subagents, `agent-${id}.jsonl`);
}

const line = (id, output, extra = {}) =>
  JSON.stringify({
    type: 'assistant',
    effort: 'xhigh',
    timestamp: new Date().toISOString(),
    isSidechain: false,
    message: {
      id,
      model: 'claude-opus-5-6',
      usage: { input_tokens: 10, cache_creation_input_tokens: 990, cache_read_input_tokens: 5000, output_tokens: output },
    },
    ...extra,
  }) + '\n';

async function until(check, what) {
  for (let i = 0; i < (WINDOWS ? 800 : 200); i++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Speaks the server side of Discord's local RPC protocol and records what it is sent.
function fakeDiscord(dir) {
  const seen = { handshakes: [], activities: [], times: [], closed: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('close', () => { seen.closed++; sockets.delete(socket); });
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 8 && buffer.length >= 8 + buffer.readInt32LE(4)) {
        const end = 8 + buffer.readInt32LE(4);
        const op = buffer.readInt32LE(0);
        const payload = JSON.parse(buffer.toString('utf8', 8, end));
        buffer = buffer.subarray(end);
        if (op === 0) {
          seen.handshakes.push(payload);
          const body = Buffer.from(JSON.stringify({ cmd: 'DISPATCH', evt: 'READY', data: {} }));
          const head = Buffer.alloc(8);
          head.writeInt32LE(1, 0);
          head.writeInt32LE(body.length, 4);
          socket.write(head); // Split on purpose: frames can arrive in pieces.
          setTimeout(() => socket.write(body), 10);
        } else {
          seen.activities.push(payload.args.activity);
          seen.times.push(Date.now());
        }
      }
    });
  });
  server.listen(WINDOWS ? '\\\\?\\pipe\\discord-ipc-0' : path.join(dir, 'discord-ipc-0'));
  const drop = () => { // What Discord does when it loses its internet connection.
    const body = Buffer.from(JSON.stringify({ code: 1000, message: 'User logout' }));
    const head = Buffer.alloc(8);
    head.writeInt32LE(2, 0);
    head.writeInt32LE(body.length, 4);
    sockets.forEach((s) => s.end(Buffer.concat([head, body])));
  };
  return { seen, drop, stop: () => new Promise((resolve) => { server.close(resolve); sockets.forEach((s) => s.destroy()); }) };
}

// Runs the command from hooks.json the way Claude Code does, without holding up the fake Discord.
async function hook(dir, event, session, pid, extra = {}, env = {}) {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks/hooks.json')));
  const { command } = hooks[event][0].hooks[0];
  const [shell, args] = HOOK_SHELL !== 'sh'
    ? [HOOK_SHELL, ['-NoProfile', '-NonInteractive', '-Command', command.replaceAll('${', '${env:')]]
    : ['sh', ['-c', command]];
  const child = spawn(shell, args, {
    env: {
      ...process.env, TMPDIR: dir, XDG_RUNTIME_DIR: '', CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_PLUGIN_DATA: path.join(dir, 'data'),
      CLAUDE_PID: String(pid), CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PLUGIN_OPTION_CLIENT_ID: CLIENT_ID,
      CLAUDE_PLUGIN_OPTION_TOKEN_COUNT: 'session', DISCORD_PRESENCE_TICK_MS: '50', ...env,
    },
  });
  let errors = '';
  child.stderr.on('data', (data) => { errors += data; });
  child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: session, transcript_path: transcriptOf(dir, session), ...extra }));
  const code = await new Promise((resolve) => {
    child.on('close', resolve);
    setTimeout(resolve, 30_000, 'still open').unref();
  });
  child.stdout.destroy();
  child.stderr.destroy();
  assert.equal(code, 0, `the ${event} hook has to finish by itself. ${errors}`);
}

test('formats model, effort and tokens', () => {
  assert.equal(presenceText({ model: 'claude-opus-5-6', effort: 'xhigh', tokens: 79_642 }), 'Opus 5.6 Extra・79.6K tokens');
  assert.equal(presenceText({ model: 'claude-haiku-5-5', tokens: 12 }), 'Haiku 5.5・12 tokens');
  assert.equal(presenceText({ model: 'claude-opus-5-6', tokens: 0 }), 'Opus 5.6');
  assert.equal(modelName('claude-opus-4-6[1m]'), 'Opus 4.6');
  assert.equal(modelName('claude-opus-4-20250514'), 'Opus 4');
  assert.equal(modelName('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(modelName('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'Sonnet 4.5');
  assert.equal(modelName('claude-3-5-sonnet-20241022'), 'Sonnet 3.5');
  assert.equal(modelName('some-private-model'), 'Claude');
  assert.equal(tokenText(999_949), '999.9K tokens');
  assert.equal(tokenText(999_950), '1M tokens');
});

test('describes what Claude is doing', () => {
  assert.equal(stateText({ status: 'busy', subagents: 0, turnTokens: 3210 }), 'Working・3.2K tokens');
  assert.equal(stateText({ status: 'busy', subagents: 0, turnTokens: 3210, turnMs: 44_000 }), 'Working・3.2K tokens');
  assert.equal(stateText({ status: 'busy', subagents: 0, turnTokens: 0, turnMs: 44_000 }), 'Working・44s');
  assert.equal(stateText({ status: 'busy', subagents: 0, turnTokens: 0 }), 'Working');
  assert.equal(stateText({ status: 'busy', subagents: 1, turnTokens: 3210 }), 'Working・1 subagent');
  assert.equal(stateText({ status: 'idle', subagents: 2, turnTokens: 0 }), 'Working・2 subagents');
  assert.equal(stateText({ status: 'idle', subagents: 0, turnTokens: 3210 }), 'Idle');
  assert.equal(stateText({ status: 'idle', statusMs: 658_900, subagents: 0 }), 'Idle・10m 58s');
  assert.equal(stateText({ status: 'idle', statusMs: 0, subagents: 0 }), 'Idle・0s');
  assert.equal(stateText({ status: 'idle', statusMs: 60_000, subagents: 0 }), 'Idle・1m 0s');
  assert.equal(stateText({ status: 'idle', statusMs: 4_882_000, subagents: 0 }), 'Idle・1h 21m');
  assert.equal(stateText({ status: undefined, subagents: 0, turnTokens: 3210 }), '');
  assert.equal(stateText({ status: 'busy', threads: 2, subagents: 0, turnTokens: 3210 }), 'Working・2 threads');
  assert.equal(stateText({ status: 'busy', threads: 2, subagents: 1, turnTokens: 3210 }), 'Working・2 threads (1 subagent)');
  assert.equal(stateText({ status: 'busy', threads: 3, subagents: 4, turnTokens: 3210 }), 'Working・3 threads (4 subagents)');
});

test('sums up what several sessions are doing', () => {
  const busy = { working: true, subagents: 2, statusMs: 9000 };
  const idle = { working: false, subagents: 0, statusMs: 4000 };
  const unknown = { working: false, subagents: 0, statusMs: undefined };
  assert.deepEqual(combine([busy, busy, idle]), { threads: 2, subagents: 4, statusMs: 4000 });
  assert.deepEqual(combine([idle, { ...idle, statusMs: 7000 }, unknown]), { threads: 0, subagents: 0, statusMs: 4000 });
  assert.deepEqual(combine([unknown]), { threads: 0, subagents: 0, statusMs: undefined });
});

test('ignores subagents that are finished or left over from an earlier process', () => {
  const dir = tempDir();
  const session = { transcript: transcriptOf(dir, 's'), pid: 1 };
  assert.deepEqual(readActivity(session), { status: undefined, statusMs: undefined, subagents: 0, turnStart: undefined, working: false });
  setStatus(dir, 1, 'busy');
  setSubagent(dir, 's', 'running', false);
  setSubagent(dir, 's', 'done', true);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(setSubagent(dir, 's', 'leftover', false), old, old);
  const { statusMs, turnStart, ...activity } = readActivity(session);
  assert.deepEqual(activity, { status: 'busy', subagents: 1, working: true });
  assert.ok(statusMs >= 58_000 && statusMs < 60_000);
  assert.ok(Math.abs(Date.now() - statusMs - turnStart) < 1000);
});

test('keeps counting when a message is sent while Claude is working', () => {
  const dir = tempDir();
  const now = Date.now();
  const start = (promptedAt) => readActivity({ transcript: transcriptOf(dir, 'one'), pid: 1, promptedAt }).turnStart;
  assert.equal(start(0), undefined, 'nothing is known yet');
  setStatus(dir, 1, 'busy'); // Since 58 s ago.
  assert.ok(Math.abs(now - 58_000 - start(now)) < 1000, 'a later message does not restart the count');
  assert.equal(start(now - 90_000), now - 90_000, 'nor does a pause within the turn');
  setStatus(dir, 1, 'idle');
  assert.equal(start(now), now, 'a message sent while idle does');
});

test('counts each message once, with subagents, and survives half-written lines', () => {
  const dir = tempDir();
  const transcript = path.join(dir, 's.jsonl');
  const subagents = path.join(dir, 's', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(transcript, line('a', 100) + line('a', 100) + line('b', 200).slice(0, 40));
  fs.writeFileSync(path.join(subagents, 'agent-1.jsonl'), line('c', 500, { isSidechain: true, effort: 'low' }));
  const usage = new SessionUsage(transcript);
  const count = (...options) => countTokens([usage.read()], ...options);
  assert.equal(count('session'), 1100 + 1500);
  assert.equal(count('turn'), 600);
  assert.deepEqual([usage.model, usage.effort], ['claude-opus-5-6', 'xhigh']);
  fs.appendFileSync(transcript, line('b', 200).slice(40));
  assert.equal(count('session'), 1100 + 1200 + 1500);
  assert.equal(count('total'), 1100 + 1200 + 1500 + 15_000);
  assert.equal(usage.context, 1200 + 5000);
  fs.appendFileSync(transcript, line('d', 7, { timestamp: new Date(Date.now() + 5000).toISOString() }));
  assert.equal(count('turn', Date.now() + 1000), 7);
});

test('adds up all sessions since the start, without what a fork or a resumed session brings along', () => {
  const dir = tempDir();
  const before = { timestamp: new Date(Date.now() - 60_000).toISOString() };
  fs.writeFileSync(transcriptOf(dir, 'resumed'), line('old', 9000, before) + line('a', 100));
  fs.writeFileSync(transcriptOf(dir, 'fork'), line('old', 9000, before) + line('a', 100) + line('b', 200));
  fs.writeFileSync(transcriptOf(dir, 'other'), line('c', 300));
  const sessions = ['resumed', 'fork', 'other'].map((name) => new SessionUsage(transcriptOf(dir, name)).read());
  assert.equal(countTokens(sessions, 'session', Date.now() - 30_000), 1100 + 1200 + 1300);
});

test('explains a bad application ID in the log', async () => {
  const dir = tempDir();
  await hook(dir, 'UserPromptSubmit', 'one', process.pid, {}, { CLAUDE_PLUGIN_OPTION_CLIENT_ID: 'my app' });
  assert.match(fs.readFileSync(path.join(dir, 'data', 'daemon.log'), 'utf8'), /client_id option must be/);
  assert.ok(!fs.existsSync(path.join(dir, 'data', 'sessions')));
});

test('says so in the log when Node.js is missing', { skip: WINDOWS }, () => {
  const dir = tempDir();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const script = fs.readFileSync(HOOK, 'utf8').replace(/^PATH=.*$/m, ''); // It would find this computer's Node.
  fs.writeFileSync(path.join(bin, 'hook.sh'), script);
  const env = { PATH: '/usr/bin:/bin', CLAUDE_PLUGIN_DATA: path.join(dir, 'data') };
  if (spawnSync('sh', ['-c', 'command -v node || command -v bun'], { env }).status === 0) return;
  assert.equal(spawnSync('sh', [path.join(bin, 'hook.sh')], { env }).status, 0);
  assert.match(fs.readFileSync(path.join(dir, 'data', 'daemon.log'), 'utf8'), /Node\.js was not found/);
});

test('stays idle between T3 Code turns, until T3 Code quits', async () => {
  const dir = tempDir();
  const discord = fakeDiscord(dir);
  // Stands in for T3 Code, with Claude as its child. Any input ends Claude.
  const t3 = spawn(process.execPath, ['-e', `
    const claude = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    process.stdin.once('data', () => claude.kill());
    console.log(claude.pid);
    setTimeout(() => {}, 60000);
  `]);
  const env = { CLAUDE_CODE_ENTRYPOINT: 't3-code', T3CODE_CLAUDE_CLI: 'mark' };
  const lock = path.join(dir, 'data', 'daemon.lock');
  const state = () => discord.seen.activities.at(-1)?.state;
  try {
    const claude = Number(await new Promise((resolve) => t3.stdout.once('data', resolve)));
    fs.writeFileSync(transcriptOf(dir, 'one'), line('a', 1000));
    await hook(dir, 'UserPromptSubmit', 'one', claude, {}, env);
    setStatus(dir, claude, 'busy');
    await until(() => state() === 'Working・1K tokens', 'the first turn');
    const { pid } = JSON.parse(fs.readFileSync(lock));
    if (WINDOWS) {
      const query = `(Get-Process -Id (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId).ProcessName`;
      const starter = spawnSync('powershell.exe', ['-NoProfile', '-Command', query], { encoding: 'utf8' }).stdout.trim();
      assert.equal(starter, 'WmiPrvSE', 'T3 Code would end a process that Claude started');
    } else {
      const args = process.platform === 'darwin' ? ['-E', '-ww'] : ['e', '-ww'];
      const marked = spawnSync('ps', [...args, '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
      assert.match(marked, /CLAUDE_PLUGIN_ROOT=/);
      assert.ok(!marked.includes('T3CODE_CLAUDE_CLI'), 'T3 Code would end a process that carries its mark');
    }

    process.kill(pid, 'SIGKILL');
    await until(() => discord.seen.closed === 1, 'the process to die');
    await hook(dir, 'UserPromptSubmit', 'one', claude, {}, env);
    await until(() => discord.seen.handshakes.length === 2, 'the next message to start it again at once');

    setStatus(dir, claude, 'idle'); // Since 58 s ago.
    await hook(dir, 'SessionEnd', 'one', claude, {}, env);
    fs.rmSync(path.join(dir, 'sessions', `${claude}.json`));
    t3.stdin.write('end');
    await until(() => /^Idle・(5[89]s|1m \d+s)$/.test(state()), 'the idle time, counted from the end of the reply');
    const idle = state();
    await until(() => state().startsWith('Idle・1m') && state() !== idle, 'the idle time to go up');
    assert.equal(discord.seen.closed, 1, 'the status never disappears again');

    await hook(dir, 'UserPromptSubmit', 'one', process.pid, {}, env); // Reopened, as another process.
    setStatus(dir, process.pid, 'busy');
    await until(() => state()?.startsWith('Working'), 'the next turn');
    await hook(dir, 'SessionEnd', 'one', claude, {}, env);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(state(), /^Working/, 'the old process ending late changes nothing');

    const file = path.join(dir, 'data', 'sessions', 'one.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), host: t3.pid }));
    await hook(dir, 'SessionEnd', 'one', process.pid, {}, env);
    await until(() => state()?.startsWith('Idle'), 'the idle time again');
    t3.kill();
    await until(() => !fs.existsSync(lock), 'the process to exit once T3 Code quits');
  } finally {
    if (!t3.killed) t3.stdin.write('end');
    t3.kill();
    await discord.stop();
    fs.rmSync(path.join(dir, 'data'), { recursive: true, force: true, maxRetries: 5 });
  }
});

test('follows sessions from first prompt to exit', async () => {
  const dir = tempDir();
  let discord = fakeDiscord(dir);
  const claude = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']); // Stands in for the second session's process.
  const lock = path.join(dir, 'data', 'daemon.lock');
  const last = () => discord.seen.activities.at(-1)?.details;
  const state = () => discord.seen.activities.at(-1)?.state;
  try {
    fs.writeFileSync(transcriptOf(dir, 'one'), '');
    await hook(dir, 'SessionStart', 'one', process.pid, { model: 'claude-opus-5-6' });
    await until(() => last() === 'Opus 5.6', 'the model on its own');
    assert.equal(discord.seen.handshakes[0].client_id, CLIENT_ID);
    assert.equal(discord.seen.activities[0].name, 'Claude Code');
    assert.match(discord.seen.activities[0].assets.large_image, /^https:.*\.png$/);

    assert.equal(state(), undefined, 'no third line while the status is unknown');
    setStatus(dir, process.pid, 'busy');
    await until(() => state() === 'Working・58s', 'the time until there are tokens');

    await hook(dir, 'UserPromptSubmit', 'one', process.pid);
    fs.appendFileSync(transcriptOf(dir, 'one'), line('a', 1000));
    await until(() => last() === 'Opus 5.6 Extra・2K tokens', 'effort and tokens');
    await until(() => state() === 'Working・1K tokens', 'the tokens for this turn');
    await hook(dir, 'UserPromptSubmit', 'one', process.pid);
    const sent = discord.seen.activities.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(discord.seen.activities.length, sent, 'a message sent while working does not reset the count');
    setSubagent(dir, 'one', 'x', false);
    setSubagent(dir, 'one', 'y', false);
    await until(() => state() === 'Working・2 subagents', 'the subagent count');
    setSubagent(dir, 'one', 'x', true);
    setSubagent(dir, 'one', 'y', true);
    setStatus(dir, process.pid, 'idle');
    await until(() => state() === 'Idle・58s', 'the idle time');
    await until(() => state() === 'Idle・59s', 'the idle time to go up');

    const count = discord.seen.activities.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(discord.seen.activities.length, count, 'an unchanged activity is not sent again');
    assert.equal(discord.seen.handshakes.length, 1, 'only one process connects');

    const file = path.join(dir, 'data', 'sessions', 'one.json');
    const hoursAgo = Date.now() - 3 * 60 * 60_000;
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), startedAt: hoursAgo, promptedAt: hoursAgo }));
    fs.utimesSync(transcriptOf(dir, 'one'), new Date(hoursAgo), new Date(hoursAgo));
    const { start } = discord.seen.activities[0].timestamps;
    discord.drop();
    await until(() => discord.seen.handshakes.length === 2, 'a new connection');
    await until(() => discord.seen.activities.length > count, 'the activity after a dropped connection');
    assert.match(state(), /^Idle・/, 'an open session stays visible however long it is idle');
    assert.ok(discord.seen.activities.every((activity) => activity.timestamps.start === start), 'the timer keeps its start');
    assert.match(fs.readFileSync(path.join(dir, 'data', 'daemon.log'), 'utf8'), /closed the connection: User logout/);

    fs.writeFileSync(transcriptOf(dir, 'two'), line('z', 0, { effort: 'low' }));
    await hook(dir, 'UserPromptSubmit', 'two', claude.pid);
    await until(() => last() === 'Opus 5.6 Low・3K tokens', 'the session prompted last, with the tokens of both');
    setStatus(dir, process.pid, 'busy');
    await until(() => last() === 'Opus 5.6 Extra・3K tokens', 'the working session, though the other was prompted later');
    setStatus(dir, claude.pid, 'busy');
    await until(() => state() === 'Working・2 threads', 'the number of working sessions');
    setSubagent(dir, 'one', 'z', false);
    await until(() => state() === 'Working・2 threads (1 subagent)', 'their subagents');
    assert.equal(last(), 'Opus 5.6 Low・3K tokens', 'the details of the one prompted last');
    setSubagent(dir, 'one', 'z', true);
    claude.kill();
    await until(() => last() === 'Opus 5.6 Extra・3K tokens', 'the first session once the second dies, whose tokens still count');
    assert.equal(state(), 'Working・1K tokens');

    const gaps = discord.seen.times.slice(1).map((time, i) => time - discord.seen.times[i]);
    assert.ok(Math.min(...gaps) >= 75, `updates are spaced out, but one came after ${Math.min(...gaps)} ms`);

    await discord.stop();
    discord = fakeDiscord(dir);
    await until(() => last() === 'Opus 5.6 Extra・3K tokens', 'the activity after Discord restarts');

    fs.appendFileSync(transcriptOf(dir, 'one'), line('b', 0)); // Written just before the end.
    await Promise.all([hook(dir, 'SessionEnd', 'one', process.pid), hook(dir, 'SessionStart', 'three', process.pid)]); // What /clear does.
    fs.writeFileSync(transcriptOf(dir, 'three'), line('c', 0));
    await until(() => last() === 'Opus 5.6 Extra・5K tokens', 'the count to go on after /clear');
    await hook(dir, 'SessionEnd', 'three', process.pid);
    await until(() => discord.seen.closed === 1, 'the connection to close');
    await until(() => !fs.existsSync(lock), 'the process to exit');
  } finally {
    claude.kill();
    await discord.stop();
    fs.rmSync(path.join(dir, 'data'), { recursive: true, force: true, maxRetries: 5 });
  }
});
