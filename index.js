import 'dotenv/config';
import axios from 'axios';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { handleMvMessage } from './mvHandler.js';

function consoleArgsToText(args) {
  return args.map((value) => {
    if (value instanceof Error) return value.stack || value.message;
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }).join(' ');
}

let lastMessageCounterWarningAt = 0;
for (const method of ['error', 'warn', 'log']) {
  const original = console[method].bind(console);
  console[method] = (...args) => {
    const output = consoleArgsToText(args);
    const isRepeatedBadMacNoise =
      /Failed to decrypt message with any known session/i.test(output) ||
      /Session error:\s*Error:\s*Bad MAC/i.test(output) ||
      (/Error:\s*Bad MAC/i.test(output) &&
        /libsignal[\\/]src[\\/](?:crypto|session_cipher)\.js/i.test(output));
    if (isRepeatedBadMacNoise) return;

    if (/Closing (?:open )?session in favor of incoming prekey bundle|Closing session:\s*SessionEntry/i.test(output)) return;

    if (/MessageCounterError:\s*Key used already or never filled/i.test(output)) {
      const now = Date.now();
      if (now - lastMessageCounterWarningAt > 60_000) {
        lastMessageCounterWarningAt = now;
        original('[WA-MV-Bot] Duplicate/out-of-order encrypted message skipped.');
      }
      return;
    }
    original(...args);
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUTH_DIR = path.resolve(process.env.BAILEYS_AUTH_DIR?.trim() || path.join(__dirname, 'auth_info'));
const CONFIG_PATH = path.join(__dirname, 'config.json');

let fileConfig = {};
try {
  const parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    fileConfig = parsed;
  }
} catch {}

function setting(name, fallback = '') {
  const value = Object.prototype.hasOwnProperty.call(process.env, name)
    ? process.env[name]
    : (fileConfig[name] ?? fallback);
  if (typeof value !== 'string') return value;
  const cleaned = value.trim();
  if (/^(YOUR_|PASTE_|PUT_YOUR_|CHANGE_ME|REPLACE_ME)/i.test(cleaned)) return '';
  return cleaned;
}

const REQUEST_GROUP_JID = '120363431695764494@g.us';
const MOVIE_GROUP_JID = '120363413254231905@g.us';
const logger = pino({ level: setting('LOG_LEVEL', 'info') });

const DAILY_MOVIE_LIMIT = 4;
const DAILY_LIMITS_PATH = path.join(__dirname, 'daily-limits.json');
const DAILY_LIMIT_TIME_ZONE = 'Asia/Colombo';
const DAILY_USAGE_SCHEMA_VERSION = 2;

function loadDailyUsageStore() {
  try {
    if (!existsSync(DAILY_LIMITS_PATH)) return {};
    const parsed = JSON.parse(readFileSync(DAILY_LIMITS_PATH, 'utf8'));
    if (
      parsed &&
      parsed.schemaVersion === DAILY_USAGE_SCHEMA_VERSION &&
      parsed.days &&
      typeof parsed.days === 'object' &&
      !Array.isArray(parsed.days)
    ) {
      return parsed.days;
    }
    return {};
  } catch {
    return {};
  }
}

const dailyUsageStore = loadDailyUsageStore();

function currentSriLankaDateKey() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: DAILY_LIMIT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const part = Object.fromEntries(parts.map(item => [item.type, item.value]));
  return part.year + '-' + part.month + '-' + part.day;
}

function saveDailyUsageStore() {
  const today = currentSriLankaDateKey();
  const cutoffDate = new Date(today + 'T00:00:00.000Z');
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - 7);
  const cutoff = cutoffDate.toISOString().slice(0, 10);

  for (const day of Object.keys(dailyUsageStore)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff) delete dailyUsageStore[day];
  }

  const temporaryPath = DAILY_LIMITS_PATH + '.tmp';
  writeFileSync(temporaryPath, JSON.stringify({
    schemaVersion: DAILY_USAGE_SCHEMA_VERSION,
    counting: 'successfully-delivered-movie-files',
    days: dailyUsageStore
  }, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporaryPath, DAILY_LIMITS_PATH);
}

function getDailyMovieUsage(userJid) {
  const day = currentSriLankaDateKey();
  const count = Number(dailyUsageStore[day]?.[userJid] || 0);
  return { day, count, remaining: Math.max(0, DAILY_MOVIE_LIMIT - count) };
}

function recordDeliveredMovie(userJid) {
  const day = currentSriLankaDateKey();
  if (!dailyUsageStore[day]) dailyUsageStore[day] = {};
  const count = Number(dailyUsageStore[day][userJid] || 0) + 1;
  dailyUsageStore[day][userJid] = count;
  saveDailyUsageStore();
  return { day, count, remaining: Math.max(0, DAILY_MOVIE_LIMIT - count) };
}

const activeMovieDeliveries = new Map();

function reserveMovieDeliverySlot(userJid) {
  const keyUser = userJid || 'anonymous';
  const usage = getDailyMovieUsage(keyUser);
  const key = usage.day + ':' + keyUser;
  const active = Number(activeMovieDeliveries.get(key) || 0);
  if (usage.count >= DAILY_MOVIE_LIMIT) {
    return { allowed: false, reason: 'limit', usage, key: '' };
  }
  if (usage.count + active >= DAILY_MOVIE_LIMIT) {
    return { allowed: false, reason: 'busy', usage, key: '' };
  }
  activeMovieDeliveries.set(key, active + 1);
  return { allowed: true, reason: '', usage, key };
}

function releaseMovieDeliverySlot(key) {
  if (!key) return;
  const active = Number(activeMovieDeliveries.get(key) || 0);
  if (active <= 1) activeMovieDeliveries.delete(key);
  else activeMovieDeliveries.set(key, active - 1);
}

const activeSearchChats = new Set();
const handledMessageIds = new Map();

function unwrapMessage(message) {
  let current = message || {};
  for (let i = 0; i < 3; i += 1) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return current;
}

function textFromMessage(message) {
  const m = unwrapMessage(message);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function contextFromMessage(message) {
  const m = unwrapMessage(message);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    null
  );
}

function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

function normalizeUserJid(jid) {
  if (typeof jid !== 'string' || !jid.trim()) return '';
  const cleaned = jid.trim().replace(/:\d+(?=@)/, '');
  if (isGroupJid(cleaned) || cleaned === 'status@broadcast' || cleaned.endsWith('@broadcast')) return '';
  return cleaned;
}

function requesterJidFromMessage(sock, message) {
  const key = message?.key || {};
  const remoteJid = key.remoteJid || '';
  if (isGroupJid(remoteJid)) {
    const candidates = key.fromMe
      ? [sock.user?.id, sock.user?.lid, key.participantAlt, key.participant]
      : [key.participantPn, key.participantAlt, key.participant, message?.participant];
    for (const candidate of candidates) {
      const normalized = normalizeUserJid(candidate);
      if (normalized) return normalized;
    }
    return '';
  }
  return normalizeUserJid(remoteJid) || normalizeUserJid(key.participantPn) ||
    normalizeUserJid(key.participantAlt) || normalizeUserJid(key.participant);
}

function getTimestampSeconds(message) {
  const raw = message?.messageTimestamp;
  if (raw == null) return NaN;
  const value = Number(typeof raw?.toNumber === 'function' ? raw.toNumber() : raw.toString?.() ?? raw);
  return Number.isFinite(value) ? value : NaN;
}

function shouldHandleUpsertMessage(message, eventType, chatJid) {
  const nowMs = Date.now();
  const messageId = message?.key?.id;
  const dedupeKey = messageId ? chatJid + ':' + messageId : '';

  if (dedupeKey && handledMessageIds.has(dedupeKey)) {
    return false;
  }

  if (eventType === 'append') {
    const timestampSeconds = getTimestampSeconds(message);
    const ageSeconds = Math.floor(nowMs / 1000) - timestampSeconds;
    if (!Number.isFinite(timestampSeconds) || timestampSeconds <= 0 || ageSeconds > 300 || ageSeconds < -30) {
      return false;
    }
  }

  if (dedupeKey) {
    handledMessageIds.set(dedupeKey, nowMs);
    if (handledMessageIds.size > 2000) {
      for (const [key, time] of handledMessageIds) {
        if (nowMs - time > 10 * 60 * 1000 || handledMessageIds.size > 1800) {
          handledMessageIds.delete(key);
        }
      }
    }
  }
  return true;
}

async function start() {
  mkdirSync(AUTH_DIR, { recursive: true });
  const credsFile = path.join(AUTH_DIR, 'creds.json');
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {}

  const sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    logger: pino({ level: 'silent' }),
    browser: ['WA-MV-Bot', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on('creds.update', async () => {
    try {
      await saveCreds();
    } catch (error) {
      logger.error({ err: error?.message || String(error) }, 'Could not save WhatsApp credentials.');
    }
  });

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      logger.info('WhatsApp connected.');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      if (shouldReconnect) {
        setTimeout(() => start().catch(error => {
          logger.error({ err: error?.message || String(error) }, 'WhatsApp reconnect failed.');
        }), 4000);
      } else {
        logger.error('WhatsApp logged this session out.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    for (const message of messages) {
      try {
        const jid = message.key?.remoteJid;
        if (!jid || !isGroupJid(jid)) continue;

        const allowedGroups = [REQUEST_GROUP_JID, MOVIE_GROUP_JID].filter(Boolean);
        if (!allowedGroups.includes(jid)) continue;

        if (!shouldHandleUpsertMessage(message, type, jid)) continue;

        const content = unwrapMessage(message.message);
        const text = textFromMessage(content);
        if (!text) continue;

        const contextInfo = contextFromMessage(content);
        if (message.key.fromMe) {
          const isBotGeneratedText = /^(?:🎬|🔎|✅|⚠️|😕|⏳|⌛|ℹ️|⛔|🔍)/u.test(text.trim());
          const isNumberedSelection = /^\d{1,2}$/.test(text) && Boolean(contextInfo?.stanzaId);
          if (isBotGeneratedText || (!isNumberedSelection && (text.length < 2 || text.length > 100))) {
            continue;
          }
        }

        if (activeSearchChats.has(jid)) continue;
        activeSearchChats.add(jid);

        try {
          const requesterJid = requesterJidFromMessage(sock, message);
          await handleMvMessage(sock, {
            message,
            jid,
            text,
            contextInfo,
            requesterJid,
            movieGroupJid: MOVIE_GROUP_JID,
            dailyLimit: DAILY_MOVIE_LIMIT,
            getUsage: getDailyMovieUsage,
            reserveSlot: reserveMovieDeliverySlot,
            releaseSlot: releaseMovieDeliverySlot,
            recordDelivered: recordDeliveredMovie,
            logger
          });
        } finally {
          activeSearchChats.delete(jid);
        }
      } catch (error) {
        logger.error({ err: error?.message || String(error) }, 'Message handling error.');
      }
    }
  });
}

process.on('unhandledRejection', error => logger.error({ err: String(error) }));
start().catch(error => {
  logger.error({ err: error }, 'Fatal startup error');
  process.exitCode = 1;
});