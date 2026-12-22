// Holds the Discord connection and keeps the activity current. Discord clears the activity when
// this process exits, which it does once no session is in use. The next prompt starts it again.
import fs from 'node:fs';
import path from 'node:path';
import { combine, readActivity } from './activity.mjs';
import { Discord } from './discord.mjs';
import { dropLock, isRunning, lockIsFresh, ownsLock, readSessions, takeLock } from './state.mjs';
import { SessionUsage, presenceText, stateText } from './usage.mjs';

const TICK_MS = Number(process.env.DISCORD_PRESENCE_TICK_MS) || 2000;
// Discord allows 5 updates per 20 s, so send on every second tick at most.
const SEND_GAP_MS = 1.5 * TICK_MS;
const UNUSED_MS = 24 * 60 * 60_000; // Also drops a crashed session whose process ID was reused.
const NAME = 'Claude Code'; // Shown after "Playing", in place of the Discord application's own name.
// assets/icon.png. Discord fetches it by link, so nothing has to be uploaded.
const ICON = 'https://raw.githubusercontent.com/aerialascent/claude-discord-rpc/main/assets/icon.png';

const dataDir = process.argv[2];
const log = (message) =>
  fs.appendFileSync(path.join(dataDir, 'daemon.log'), `${new Date().toISOString()} ${message}\n`);

let discord;
let usage;
let shown;
let sentAt = 0;
let lastError;
let start;

function lastActive(session) {
  let written = 0;
  try {
    written = fs.statSync(session.transcript).mtimeMs;
  } catch {}
  return Math.max(written, session.startedAt, session.promptedAt);
}

const isOpen = (session) => !session.idleSince && isRunning(session.pid);

// A thread whose Claude process T3 Code has closed for now.
const closedActivity = (session) => ({
  status: 'idle',
  statusMs: Math.max(0, Date.now() - (session.idleSince ?? lastActive(session))),
  subagents: 0,
  working: false,
});

// Sessions in use, starting with the one to show: working ones first, then whichever you prompted
// last. Going by prompts keeps the presence from flipping between sessions that work side by side.
function liveSessions() {
  const live = readSessions(dataDir).filter((session) => {
    if (isOpen(session) || (session.host && isRunning(session.host))) return Date.now() - lastActive(session) < UNUSED_MS;
    fs.rmSync(session.file, { force: true });
    return false;
  });
  return live
    .map((session) => ({ ...session, ...(isOpen(session) ? readActivity(session) : closedActivity(session)) }))
    .sort((a, b) => b.working - a.working || b.promptedAt - a.promptedAt || b.startedAt - a.startedAt);
}

function report(error) {
  if (error.message !== lastError) log(error.message);
  lastError = error.message;
}

async function tick() {
  if (!ownsLock(dataDir)) return false;
  takeLock(dataDir);
  const sessions = liveSessions();
  const [session] = sessions;
  if (!session) return false;

  if (discord && discord.clientId !== session.clientId) discord.end(new Error('The application ID changed'));
  if (discord && !discord.open) {
    log(discord.error.message); // Discord does this whenever it loses its own internet connection.
    discord = undefined;
  }
  if (!discord) {
    try {
      discord = await Discord.connect(session.clientId, report);
      shown = undefined;
      lastError = undefined;
      log('Connected to Discord');
    } catch (error) {
      report(error);
    }
  }
  if (!discord) return true;

  if (usage?.transcript !== session.transcript) usage = new SessionUsage(session.transcript);
  // One start time throughout, or Discord's timer would restart with every reconnection.
  start ??= Math.min(...sessions.map((each) => each.startedAt));
  const current = usage.read(session.tokenCount, session.turnStart);
  const details = presenceText({ ...current, model: current.model ?? session.model });
  const turnMs = session.turnStart && Math.max(0, Date.now() - session.turnStart);
  const state = stateText({ ...session, ...combine(sessions), turnTokens: current.turnTokens, turnMs });
  if (`${details}\n${state}` !== shown && Date.now() - sentAt >= SEND_GAP_MS) {
    discord.setActivity({
      name: NAME,
      type: 0,
      timestamps: { start },
      assets: { large_image: ICON, large_text: NAME },
      ...(details && { details }),
      ...(state && { state }),
    });
    shown = `${details}\n${state}`;
    sentAt = Date.now();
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
