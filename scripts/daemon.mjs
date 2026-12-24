// Holds the Discord connection and keeps the activity current. Discord clears the activity when
// this process exits, which it does once no session is in use. The next prompt starts it again.
import fs from 'node:fs';
import path from 'node:path';
import { combine, readActivity } from './activity.mjs';
import { Discord } from './discord.mjs';
import { dropLock, isRunning, lockIsFresh, ownsLock, readSessions, remove, takeLock } from './state.mjs';
import { SessionUsage, countTokens, presenceText, stateText } from './usage.mjs';

const TICK_MS = Number(process.argv[3]) || 2000;
// Discord allows 5 updates per 20 s, so send on every second tick at most.
const SEND_GAP_MS = 1.5 * TICK_MS;
const LINGER_MS = 3 * TICK_MS; // Keeps the status and its count going through /clear or a quick restart.
const UNUSED_MS = 24 * 60 * 60_000; // Also drops a crashed session whose process ID was reused.
const NAME = 'Claude Code'; // Shown after "Playing", in place of the Discord application's own name.
// assets/icon.png. Discord fetches it by link, so nothing has to be uploaded.
const ICON = 'https://raw.githubusercontent.com/aerialascent/claude-discord-rpc/main/assets/icon.png';

const dataDir = process.argv[2];
const log = (message) =>
  fs.appendFileSync(path.join(dataDir, 'daemon.log'), `${new Date().toISOString()} ${message}\n`);

const usages = new Map(); // Transcript => usage, for every session since the start, ended ones included.
let live = [];
let discord;
let shown;
let sentAt = 0;
let lastError;
let start;
let seenAt = Date.now();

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
    remove(session.file);
    return false;
  });
  return live
    .map((session) => ({ ...session, ...(isOpen(session) ? readActivity(session) : closedActivity(session)) }))
    .sort((a, b) => b.working - a.working || b.promptedAt - a.promptedAt || b.startedAt - a.startedAt);
}

// Reads what sessions wrote. One that just ended is read once more, for its last messages.
function readUsage(sessions) {
  const transcripts = sessions.map((session) => session.transcript);
  for (const transcript of new Set([...transcripts, ...live])) {
    if (!usages.has(transcript)) usages.set(transcript, new SessionUsage(transcript));
    usages.get(transcript).read();
  }
  live = transcripts;
}

function report(error) {
  if (error.message !== lastError) log(error.message);
  lastError = error.message;
}

async function tick() {
  if (!ownsLock(dataDir)) return false;
  takeLock(dataDir);
  const sessions = liveSessions();
  readUsage(sessions);
  const [session] = sessions;
  if (!session) return Date.now() - seenAt < LINGER_MS;
  seenAt = Date.now();
  // One start time throughout, for Discord's timer and for the tokens.
  start ??= Math.min(...sessions.map((each) => each.startedAt));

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

  const usage = usages.get(session.transcript);
  const tokens = session.tokenCount === 'context' ? usage.context : countTokens(usages.values(), session.tokenCount, start);
  const details = presenceText({ model: usage.model ?? session.model, effort: usage.effort, tokens });
  const turnMs = session.turnStart && Math.max(0, Date.now() - session.turnStart);
  const state = stateText({ ...session, ...combine(sessions), turnTokens: countTokens([usage], 'turn', session.turnStart), turnMs });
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
  remove(path.join(dataDir, 'daemon.log'));
  takeLock(dataDir);
  while (await tick()) await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  if (ownsLock(dataDir)) dropLock(dataDir);
}
process.exit(0);
