// Alerts from the MQTT bus to a Telegram chat (serve.mjs feeds it every alerts/<source>/<id>), with
// sensitive details removed first: a message leaves the network through Telegram's servers.
//
// Settings in .run/telegram.json (local, never in git):
//   {token, chatId, enabled, minLevel: "warning" | "critical", clears, skipSources: ["measureio"], link?}
// Off until switched on (the MQTT broker tile, or POST /api/telegram). What was sent, per topic, is
// kept in .run/telegram-state.json, so a broker restart replaying the retained alerts sends nothing again.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const LEVELS = { info: 0, warning: 1, critical: 2 };
const ICON = { info: 'ℹ️', warning: '⚠️', critical: '🛑' };

const readJson = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
function writeJson(path, value) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

// ---- redaction
//
// 1. Alerts whose details are sensitive in themselves (who logged in from where, a hidden site's secret
//    path, an open port, connection errors) go out as a fixed sentence; the details stay on the dashboard.
// 2. Every text that goes out is then scrubbed of anything that looks like an address, account,
//    path or secret.
// The "How to fix" steps are never sent: they name hosts and commands. A link to the hub can be.

const BY_KEY = [
  [/^login-after-failures:/, (a) => `Successful SSH login after ${(a.message.match(/after (\d+) failed/) ?? [])[1] ?? 'several'} failed attempts`],
  [/^login-new-ip:/, () => 'SSH login from a new IP address'],
  [/^login-root:/, () => 'Direct root SSH login'],
  [/^hidden-public:/, () => 'A hidden site answers publicly'],
  [/^hidden-traffic:/, () => 'A hidden site is getting traffic'],
  [/^port:/, () => 'An unexpected port is open to the internet'],
  [/^monitor:down/, () => 'The server is down: SSH and the website are both unreachable'],
  [/^monitor:ssh/, () => 'Cannot collect the server\'s status over SSH (the website still answers)'],
  [/^collector-error:/, () => 'The server status collector reported an error'],
  [/^cert-error:/, (a) => `Certificate problem for ${(a.key.split(':')[1] ?? 'a site')}`],
  [/^down:/, (a) => `${hostOf(a.key.slice(5))} is not responding`],
];
const BY_MESSAGE = [
  [/tried to use sudo but is not in sudoers/, () => 'Someone not in sudoers tried to use sudo'],
];

const hostOf = (url) => { try { return new URL(url).host; } catch { return 'A site'; } };

export function scrub(text) {
  return String(text ?? '')
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|apikey|bearer|authorization)(\s*[:=]\s*|\s+)\S+/gi, '$1 [hidden]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[hidden]')                                  // keys, tokens, hashes
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, '[email]')
    .replace(/\bhttps?:\/\/([^/\s)]+)\/[^\s)]+/gi, 'https://$1/…')                    // keep the host, not the path
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[IP]')
    .replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4})*::[0-9a-f:]*/gi, '[IP]')
    .replace(/\b[\w-]+(\.[\w-]+)*\.(ts\.net|local|lan|internal|home\.arpa)\b/gi, '[host]')
    .replace(/\b[A-Z]:\\[^\s)"']+/g, '[path]')
    .replace(/(^|[\s(])\/(home|root|Users)\/[^\s)"']*/g, '$1[path]')
    .replace(/\b(?:\w+)@(?:[\w-]+)(?=[\s:)]|$)/g, '[account]');                     // user@host
}

/** {title, text} for Telegram: the alert with sensitive details removed. */
export function redact(source, a) {
  let title = String(a.title ?? source);
  let message = String(a.message ?? '');
  const rule = BY_KEY.find(([re]) => re.test(a.key ?? '')) ?? BY_MESSAGE.find(([re]) => re.test(message));
  if (rule) message = rule[1](a);
  if (source === 'measureio') {        // project names are clients' names
    title = 'measureio';
    message = a.level === 'info' ? 'A project needs review' : 'A project run failed';
  }
  return { title: scrub(title), text: scrub(message) };
}

// ---- forwarding

export class TelegramForwarder {
  constructor(runtime, log = console.log) {
    this.file = join(runtime, 'telegram.json');
    this.stateFile = join(runtime, 'telegram-state.json');
    this.runtime = runtime;
    this.log = log;
    this.queue = Promise.resolve();
    this.lastError = null;
    this.lastSent = null;
  }

  settings() {
    const s = readJson(this.file, {});
    return {
      configured: Boolean(s.token && s.chatId), enabled: Boolean(s.enabled),
      minLevel: s.minLevel === 'critical' ? 'critical' : 'warning', clears: s.clears !== false,
      skipSources: Array.isArray(s.skipSources) ? s.skipSources : ['measureio'], link: typeof s.link === 'string' ? s.link : '',
    };
  }

  /** The settings without the token, for the API. */
  describe() {
    const s = this.settings();
    const active = Object.values(readJson(this.stateFile, {})).filter((e) => e.sent).length;
    return { ...s, active, lastSent: this.lastSent, lastError: this.lastError };
  }

  update(patch) {
    const s = readJson(this.file, {});
    if (!s.token || !s.chatId) throw new Error('Telegram is not set up: no bot token and chat id in .run/telegram.json.');
    if (patch.enabled !== undefined) s.enabled = Boolean(patch.enabled);
    if (patch.minLevel !== undefined) {
      if (!['warning', 'critical'].includes(patch.minLevel)) throw new Error('minLevel: warning or critical');
      s.minLevel = patch.minLevel;
    }
    if (patch.clears !== undefined) s.clears = Boolean(patch.clears);
    mkdirSync(this.runtime, { recursive: true });
    writeJson(this.file, s);
    if (patch.enabled === true) this.send('✅ Alerts from the local services hub are on. Sensitive details are left out; see the dashboard for them.');
    return this.describe();
  }

  /** Forget an alert without a message (the hub cleared it itself: its device went offline or out of service). */
  forget(topic) {
    const state = readJson(this.stateFile, {});
    if (state[topic]) { delete state[topic]; this.save(state); }
  }

  /** Every alerts/<source>/<id> message from the bus, retained replays included. */
  onAlert(topic, payload) {
    const [, source] = topic.split('/');
    const s = this.settings();
    const state = readJson(this.stateFile, {});
    const prev = state[topic];
    if (!payload.length) {
      if (!prev) return;
      delete state[topic];
      this.save(state);
      if (prev.sent && s.enabled && s.configured && s.clears) this.send(`✅ Cleared · ${prev.title}\n${prev.text}`);
      return;
    }
    let a;
    try { a = JSON.parse(payload.toString()); } catch { return; }
    const stamp = `${a.since ?? ''}|${a.level}`;
    if (prev?.stamp === stamp) return;                                 // a replay, or only its wording changed
    const isNew = !prev || (LEVELS[a.level] ?? 0) > (LEVELS[prev.level] ?? 0) || String(a.since ?? '') !== String(prev.since ?? '');
    const wanted = s.enabled && s.configured && (LEVELS[a.level] ?? 0) >= LEVELS[s.minLevel] && !s.skipSources.includes(source);
    const { title, text } = redact(source, a);
    state[topic] = { stamp, level: a.level, since: a.since ?? null, title, text, sent: Boolean(prev?.sent) || (isNew && wanted) };
    this.save(state);
    if (isNew && wanted) {
      const link = s.link ? `\n${s.link}` : '';
      this.send(`${ICON[a.level] ?? ''} ${String(a.level).toUpperCase()} · ${title}\n${text}${link}`);
    }
  }

  save(state) {
    mkdirSync(this.runtime, { recursive: true });
    writeJson(this.stateFile, state);
  }

  /** Queued, at most one a second (Telegram's limit for one chat). Failures are noted, never thrown. */
  send(text) {
    const s = readJson(this.file, {});
    if (!s.token || !s.chatId) return Promise.resolve(false);
    this.queue = this.queue.then(async () => {
      try {
        const res = await fetch(`https://api.telegram.org/bot${s.token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: s.chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`Telegram answered HTTP ${res.status}`);
        this.lastSent = new Date().toISOString();
        this.lastError = null;
      } catch (error) {
        this.lastError = String(error.message).replaceAll(s.token, '[token]');
        this.log(`Telegram: ${this.lastError}`);
      }
      await new Promise((r) => setTimeout(r, 1100));
    });
    return this.queue;
  }
}
