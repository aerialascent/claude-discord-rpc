// Reads model, effort and token usage from a session's transcript files.
import fs from 'node:fs';
import path from 'node:path';

const EFFORT = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra', max: 'Max' };

// Unrecognised model IDs become plain "Claude", so a private ID never reaches a public profile.
export function modelName(id) {
  if (!id) return undefined;
  let m = /claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?!\d)/.exec(id);
  if (m) return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
  m = /claude-(\d)(?:-(\d))?-([a-z]+)/.exec(id);
  if (m) return `${m[3][0].toUpperCase()}${m[3].slice(1)} ${m[1]}${m[2] ? `.${m[2]}` : ''}`;
  return 'Claude';
}

export function tokenText(n) {
  const short = (value, unit) => `${value.toFixed(1).replace(/\.0$/, '')}${unit}`;
  if (n >= 999_950) return `${short(n / 1e6, 'M')} tokens`;
  if (n >= 1000) return `${short(n / 1e3, 'K')} tokens`;
  return `${n} token${n === 1 ? '' : 's'}`;
}

export function presenceText({ model, effort, tokens }) {
  const left = [modelName(model), EFFORT[effort]].filter(Boolean).join(' ');
  return [left, tokens ? tokenText(tokens) : ''].filter(Boolean).join('・');
}

export function durationText(ms) {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export function stateText({ status, statusMs, threads = 1, subagents, turnTokens, turnMs }) {
  const agents = subagents ? `${subagents} subagent${subagents === 1 ? '' : 's'}` : '';
  if (threads > 1) return `Working・${threads} threads${agents && ` (${agents})`}`;
  if (agents) return `Working・${agents}`;
  if (!status) return '';
  if (status === 'idle') return statusMs === undefined ? 'Idle' : `Idle・${durationText(statusMs)}`;
  if (turnTokens) return `Working・${tokenText(turnTokens)}`;
  // Claude Code records tokens only when a step finishes, so show the time until the first one does.
  return turnMs === undefined ? 'Working' : `Working・${durationText(turnMs)}`;
}

// Follows one append-only transcript file, parsing only what was added since the last read.
class TranscriptFile {
  offset = 0;
  messages = new Map(); // One message spans several lines that repeat its usage, so key by message ID.
  last = undefined;

  constructor(file) {
    this.file = file;
  }

  read() {
    let fd;
    try {
      fd = fs.openSync(this.file, 'r');
    } catch {
      return;
    }
    try {
      const { size } = fs.fstatSync(fd);
      if (size < this.offset) {
        this.offset = 0;
        this.messages.clear();
      }
      const chunk = Buffer.alloc(size - this.offset);
      const length = fs.readSync(fd, chunk, 0, chunk.length, this.offset);
      const end = chunk.subarray(0, length).lastIndexOf(10) + 1; // Leave a half-written line for later.
      this.offset += end;
      for (const line of chunk.toString('utf8', 0, end).split('\n')) {
        if (line.includes('"assistant"')) this.add(line);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  add(line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const message = entry.message;
    if (entry.type !== 'assistant' || !message?.usage || message.model === '<synthetic>') return;
    this.messages.set(message.id, { at: Date.parse(entry.timestamp), usage: message.usage });
    if (!entry.isSidechain) this.last = { model: message.model, effort: entry.effort, usage: message.usage };
  }
}

const written = (u) => (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
const withReads = (u) => written(u) + (u.cache_read_input_tokens ?? 0);

export class SessionUsage {
  files = new Map();

  constructor(transcript) {
    this.transcript = transcript;
  }

  file(name) {
    if (!this.files.has(name)) this.files.set(name, new TranscriptFile(name));
    return this.files.get(name);
  }

  read() {
    const main = this.file(this.transcript);
    main.read();
    const subagents = path.join(this.transcript.replace(/\.jsonl$/, ''), 'subagents');
    try {
      for (const name of fs.readdirSync(subagents, { recursive: true })) {
        if (name.endsWith('.jsonl')) this.file(path.join(subagents, name)).read();
      }
    } catch {}
    const { model, effort, usage } = main.last ?? {};
    Object.assign(this, { model, effort, context: usage ? withReads(usage) : 0 });
    return this;
  }
}

const COUNT = { turn: (u) => u.output_tokens ?? 0, total: withReads };

// Adds up what these sessions used since `since`. A forked session starts with a copy of the other's
// messages, so each message ID counts once.
export function countTokens(sessions, kind, since = 0) {
  const count = COUNT[kind] ?? written;
  const counted = new Set();
  let tokens = 0;
  for (const { files } of sessions) {
    for (const { messages } of files.values()) {
      for (const [id, { at, usage }] of messages) {
        if (at < since || counted.has(id)) continue;
        counted.add(id);
        tokens += count(usage);
      }
    }
  }
  return tokens;
}
