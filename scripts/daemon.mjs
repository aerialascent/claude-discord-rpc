// Holds the Discord connection and keeps the activity current. Discord clears the activity when
// this process exits, which it does once no session is in use. The next prompt starts it again.
import fs from 'node:fs';
import path from 'node:path';
import { readActivity } from './activity.mjs';
import { Discord } from './discord.mjs';
import { dropLock, lockIsFresh, ownsLock, readSessions, takeLock } from './state.mjs';
import { SessionUsage, presenceText, stateText } from './usage.mjs';

const TICK_MS = Number(process.env.DISCORD_PRESENCE_TICK_MS) || 5000; // Discord allows 5 updates per 20 s.
const RETRY_MS = 3 * TICK_MS;
const IDLE_MS = 30 * 60_000;
const NAME = 'Claude Code'; // Shown after "Playing", in place of the Discord application's own name.
// assets/icon.png. Discord fetches it by link, so nothing has to be uploaded.
const ICON = 'https://raw.githubusercontent.com/aerialascent/claude-discord-rpc/main/assets/icon.png';

const dataDir = process.argv[2];
const log = (message) =>
  fs.appendFileSync(path.join(dataDir, 'daemon.log'), `${new Date().toISOString()} ${message}\n`);

let discord;
let usage;
let shown;
let lastError;
let retryAt = 0;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function lastActive(session) {
  let written = 0;
  try {
    written = fs.statSync(session.transcript).mtimeMs;
  } catch {}
  return Math.max(written, session.startedAt, session.promptedAt);
}

// The session you prompted last. Going by prompts keeps the presence from flipping between
// sessions that are working at the same time.
function currentSession() {
  const live = readSessions(dataDir).filter((session) => {
    if (isRunning(session.pid)) return Date.now() - lastActive(session) < IDLE_MS;
    fs.rmSync(session.file, { force: true });
    return false;
  });
  return live.sort((a, b) => b.promptedAt - a.promptedAt || b.startedAt - a.startedAt)[0];
}

function report(error) {
  if (error.message !== lastError) log(error.message);
  lastError = error.message;
}

async function tick() {
  if (!ownsLock(dataDir)) return false;
  takeLock(dataDir);
  const session = currentSession();
  if (!session) return false;

  if (discord && (!discord.open || discord.clientId !== session.clientId)) {
    discord.end(new Error('Reconnecting'));
    discord = undefined;
  }
  if (!discord && Date.now() >= retryAt) {
    try {
      discord = await Discord.connect(session.clientId, report);
      shown = undefined;
      lastError = undefined;
      log('Connected to Discord');
    } catch (error) {
      retryAt = Date.now() + RETRY_MS;
      report(error);
    }
  }
  if (!discord) return true;

  if (usage?.transcript !== session.transcript) usage = new SessionUsage(session.transcript);
  const current = usage.read(session.tokenCount, session.promptedAt);
  const details = presenceText({ ...current, model: current.model ?? session.model });
  const state = stateText({ ...readActivity(session), turnTokens: current.turnTokens });
  if (`${details}\n${state}` !== shown) {
    discord.setActivity({
      name: NAME,
      type: 0,
      assets: { large_image: ICON, large_text: NAME },
      ...(details && { details }),
      ...(state && { state }),
    });
    shown = `${details}\n${state}`;
  }
  return true;
}

if (!lockIsFresh(dataDir)) {
  fs.rmSync(path.join(dataDir, 'daemon.log'), { force: true });
  takeLock(dataDir);
  while (await tick()) await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  if (ownsLock(dataDir)) dropLock(dataDir);
}
process.exit(0);
