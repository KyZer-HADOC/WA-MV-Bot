import 'dotenv/config';
import http from 'node:http';
import { URL } from 'node:url';
import { execSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMP_DIR = path.join('/home/container', 'temp_cache');
try {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  process.env.TMPDIR = TEMP_DIR;
  process.env.TEMP = TEMP_DIR;
  process.env.TMP = TEMP_DIR;
} catch (err) {
  console.error('Failed to set custom TMPDIR:', err);
}

import axios from 'axios';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

const AUTH_DIR = path.resolve(process.env.BAILEYS_AUTH_DIR?.trim() || path.join(__dirname, 'auth_info'));
const API_PORT = Number(process.env.API_PORT || process.env.PORT || process.env.SERVER_PORT || 26380);

const BASE_URL = 'https://api.laksidu.site';
const API_KEY = 'lakiya_b24d76d7966620b471a99b0f13fe7b5e63e8254ec7c0e289d52c4b7495901b63';
const MOVIE_GROUP_JID = '120363413254231905@g.us';
const MAX_WA_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const MIN_MOVIE_BYTES = 1024 * 1024; // 1 MB minimum to avoid small HTML/error pages

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

function isEnospcError(err) {
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  const text = String(err?.message || err?.cause?.message || err || '');
  return code === 'ENOSPC' || /ENOSPC|no space left on device/i.test(text);
}

function formatExactError(err, fallback = 'Failed to complete request') {
  const detail =
    err?.output?.payload?.message ||
    err?.response?.data?.error ||
    err?.response?.data?.message ||
    err?.cause?.message ||
    err?.message ||
    String(err || '');
  const codePrefix = err?.code ? `[${err.code}] ` : '';
  const cleanDetail = String(detail || fallback).trim() || fallback;

  if (isEnospcError(err)) {
    return `Server disk/tmp full (${codePrefix}${cleanDetail})`;
  }
  return `${codePrefix}${cleanDetail}`;
}

function logDiskUsageOnStartup() {
  try {
    const dfOut = execSync('df -h', { encoding: 'utf8', timeout: 5000 }).trim();
    logger.info({ df: dfOut, tempDir: TEMP_DIR }, 'Disk usage (df -h) & custom TEMP_DIR configured');
  } catch (err) {
    logger.warn({ err: formatExactError(err) }, 'Could not run df -h on startup');
  }
}

process.on('uncaughtException', (err) => {
  logger.error({ err: String(err?.stack || err) }, 'Caught uncaughtException without crashing backend.');
});

process.on('unhandledRejection', (reason) => {
  logger.error({ reason: String(reason) }, 'Caught unhandledRejection without crashing backend.');
});

const apiClient = axios.create({
  baseURL: BASE_URL,
  timeout: 30000,
  headers: {
    'x-api-key': API_KEY
  }
});

let sock = null;
let waStatus = 'connecting';
let latestQr = '';
let isStartingWa = false;
let reconnectTimer = null;

function toSafeString(v) {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function extractList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['results', 'data', 'movies', 'items', 'search_results']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function extractObject(payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return payload.data;
  }
  if (payload?.movie && typeof payload.movie === 'object') {
    return payload.movie;
  }
  return payload;
}

function pickUrl(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') {
    const s = obj.trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }
  if (typeof obj !== 'object') return '';
  for (const k of [
    'url',
    'link',
    'dl_url',
    'download_url',
    'direct_link',
    'direct_url',
    'stream_url',
    'file_url',
    'download',
    'mirror',
    'href'
  ]) {
    const s = toSafeString(obj?.[k]);
    if (/^https?:\/\//i.test(s)) return s;
  }
  return '';
}

function parseSizeBytes(text = '') {
  const match = String(text || '').match(/(\d+(?:\.\d+)?)\s*(TB|TiB|GB|GiB|MB|MiB)/i);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (unit.startsWith('t')) return Math.round(num * 1024 * 1024 * 1024 * 1024);
  if (unit.startsWith('g')) return Math.round(num * 1024 * 1024 * 1024);
  return Math.round(num * 1024 * 1024);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return 'Unknown';
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
}

function isNonVideoUrl(url = '') {
  return /\.(?:jpg|jpeg|png|gif|webp|svg|css|js|html|htm|php)(?:\?|$)/i.test(String(url || ''));
}

function extractQualityOptions(movieObj) {
  const options = [];
  const visited = new WeakSet();

  function walk(node, hint = '') {
    if (!node) return;
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (/^https?:\/\//i.test(trimmed) && !isNonVideoUrl(trimmed)) {
        const sizeBytes = parseSizeBytes(hint);
        options.push({
          label: toSafeString(hint) || 'Video Link',
          url: trimmed,
          sizeBytes,
          sizeText: sizeBytes > 0 ? formatBytes(sizeBytes) : 'Check on send',
          disabled: sizeBytes > MAX_WA_BYTES,
          reason: sizeBytes > MAX_WA_BYTES ? 'Over 2 GB WA limit' : ''
        });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, hint);
      return;
    }
    if (typeof node === 'object') {
      if (visited.has(node)) return;
      visited.add(node);

      const labelParts = [
        hint,
        node?.quality,
        node?.label,
        node?.name,
        node?.title,
        node?.size,
        node?.server,
        node?.resolution
      ].filter(v => typeof v === 'string' || typeof v === 'number');

      const combinedLabel = labelParts.join(' • ').trim();
      const sizeBytes = parseSizeBytes(combinedLabel);
      const directUrl = pickUrl(node);

      if (/^https?:\/\//i.test(directUrl) && !isNonVideoUrl(directUrl)) {
        options.push({
          label: combinedLabel || 'Video Link',
          url: directUrl,
          sizeBytes,
          sizeText: sizeBytes > 0 ? formatBytes(sizeBytes) : 'Check on send',
          disabled: sizeBytes > MAX_WA_BYTES,
          reason: sizeBytes > MAX_WA_BYTES ? 'Over 2 GB WA limit' : ''
        });
      }

      for (const [k, v] of Object.entries(node)) {
        if (['poster', 'image', 'thumbnail', 'cover', 'backdrop', 'banner'].includes(String(k).toLowerCase())) continue;
        walk(v, `${combinedLabel} ${k}`.trim());
      }
    }
  }

  walk(movieObj);

  const unique = [];
  for (const opt of options) {
    if (!unique.some(u => u.url === opt.url)) {
      unique.push(opt);
    }
  }

  unique.sort((a, b) => {
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
    const rank = (str) => {
      const s = String(str || '').toLowerCase();
      if (/\b720p?\b/.test(s)) return 1;
      if (/\b480p?\b/.test(s)) return 2;
      if (/\b360p?\b/.test(s)) return 3;
      if (/\b1080p?\b/.test(s)) return 4;
      return 5;
    };
    return rank(a.label) - rank(b.label);
  });

  return unique.slice(0, 12);
}

async function verifyMovieStream(url) {
  let res;
  try {
    res = await axios.get(url, {
      responseType: 'stream',
      timeout: 20000,
      maxRedirects: 8,
      headers: {
        Range: 'bytes=0-1023',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'video/*,application/octet-stream;q=0.9,*/*;q=0.1'
      },
      validateStatus: s => s >= 200 && s < 400
    });

    const h = res?.headers || {};
    const ct = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
    const cr = String(h['content-range'] || '');
    const rangeTotal = Number(cr.match(/\/(\d+)$/)?.[1] || 0);
    const cl = Number(h['content-length'] || 0);
    const totalBytes = rangeTotal || (res?.status === 206 ? 0 : cl);

    res?.data?.on?.('error', () => {});
    res?.data?.destroy?.();

    if (ct === 'text/html' || ct.startsWith('text/')) {
      return {
        ok: false,
        isHtml: ct === 'text/html',
        reason: `Resolved link returned ${ct || 'text'} (HTML download page), not a movie file.`
      };
    }

    if (totalBytes > 0 && totalBytes < MIN_MOVIE_BYTES) {
      return {
        ok: false,
        isHtml: false,
        reason: `Resolved file is only ${(totalBytes / 1024).toFixed(1)} KB (not a real movie file).`
      };
    }

    if (totalBytes > MAX_WA_BYTES) {
      return {
        ok: false,
        isHtml: false,
        reason: 'Movie file exceeds 2 GB WhatsApp limit.'
      };
    }

    return { ok: true, isHtml: false, totalBytes };
  } catch (err) {
    res?.data?.on?.('error', () => {});
    res?.data?.destroy?.();
    return {
      ok: false,
      isHtml: false,
      reason: formatExactError(err, 'Unable to verify movie stream')
    };
  }
}

async function extractCandidateUrlsFromHtml(pageUrl) {
  try {
    const resp = await axios.get(pageUrl, {
      timeout: 20000,
      maxRedirects: 8,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'text/html,application/xhtml+xml,*/*',
        Referer: pageUrl
      }
    });

    const html = typeof resp?.data === 'string' ? resp.data : '';
    const finalPageUrl = resp?.request?.res?.responseUrl || pageUrl;
    if (!html) return [];

    const found = [];
    const pushCandidate = (raw) => {
      if (!raw) return;
      const cleaned = String(raw)
        .replace(/&amp;/g, '&')
        .replace(/\\u002F/gi, '/')
        .replace(/\\\//g, '/')
        .trim();
      if (!cleaned || cleaned.startsWith('javascript:') || cleaned.startsWith('mailto:') || cleaned === '#') return;
      try {
        const resolved = new URL(cleaned, finalPageUrl).toString();
        if (/^https?:\/\//i.test(resolved) && !isNonVideoUrl(resolved) && !found.includes(resolved)) {
          found.push(resolved);
        }
      } catch {}
    };

    const metaRefresh = html.match(/content\s*=\s*["'][^"']*url=([^"';\s]+)/gi) || [];
    for (const m of metaRefresh) {
      const u = m.split(/url=/i)[1];
      pushCandidate(u);
    }

    const attrRegex = /(?:href|src|action|data-url|data-href|data-link|data-download|data-file|data-src)\s*=\s*["']([^"']+)["']/gi;
    let m;
    while ((m = attrRegex.exec(html)) !== null) {
      pushCandidate(m[1]);
    }

    const absMatches = html.match(/https?:\/\/[^\s"'<>()\\]+/gi) || [];
    for (const u of absMatches) pushCandidate(u);

    found.sort((a, b) => {
      const score = (u) => {
        const s = u.toLowerCase();
        if (/\.(?:mp4|mkv|avi|mov|webm)(?:\?|$)/.test(s)) return 1;
        if (/(?:download|dl|stream|getfile|file|mirror|token)/.test(s)) return 2;
        return 3;
      };
      return score(a) - score(b);
    });

    return found.slice(0, 25);
  } catch {
    return [];
  }
}

async function resolveFinalVideoUrl(dlUrl, quality = '') {
  let candidateUrl = toSafeString(dlUrl);
  if (!candidateUrl) return { url: '', check: { ok: false, reason: 'Missing quality URL' } };

  for (const endpoint of ['/cinesubz/dl/v2', '/cinesubz/dl']) {
    try {
      const resp = await apiClient.get(endpoint, {
        params: { url: candidateUrl, quality, api_key: API_KEY }
      });
      const obj = extractObject(resp?.data);
      const nextUrl = pickUrl(obj) || pickUrl(resp?.data);
      if (nextUrl && /^https?:\/\//i.test(nextUrl)) {
        candidateUrl = nextUrl;
        break;
      }
    } catch {}
  }

  let check = await verifyMovieStream(candidateUrl);
  if (check?.ok) {
    return { url: candidateUrl, check };
  }

  if (check?.isHtml) {
    const htmlCandidates = await extractCandidateUrlsFromHtml(candidateUrl);
    for (const subUrl of htmlCandidates) {
      const subCheck = await verifyMovieStream(subUrl);
      if (subCheck?.ok) {
        return { url: subUrl, check: subCheck };
      }
    }
  }

  return {
    url: candidateUrl,
    check: check || { ok: false, reason: 'Resolved link returned text/html (HTML download page), not a movie file.' }
  };
}

async function downloadToTempCache(url) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const tempFile = path.join(TEMP_DIR, `movie_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.mp4`);

  const resp = await axios.get(url, {
    responseType: 'stream',
    timeout: 120000,
    maxRedirects: 8,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Accept: '*/*'
    }
  });

  await pipeline(resp.data, fs.createWriteStream(tempFile));
  const stat = fs.statSync(tempFile);
  if (!stat.size || stat.size < MIN_MOVIE_BYTES) {
    try { fs.unlinkSync(tempFile); } catch {}
    throw new Error(`Downloaded file too small (${stat.size || 0} bytes)`);
  }
  if (stat.size > MAX_WA_BYTES) {
    try { fs.unlinkSync(tempFile); } catch {}
    throw new Error('Movie file exceeds 2 GB WhatsApp limit');
  }
  return tempFile;
}

function scheduleWhatsAppReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startWhatsApp().catch((err) => {
      logger.error({ err: formatExactError(err) }, 'WhatsApp reconnect error');
      scheduleWhatsAppReconnect();
    });
  }, 5000);
}

async function startWhatsApp() {
  if (isStartingWa) return;
  isStartingWa = true;

  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {}

    sock = makeWASocket({
      auth: state,
      ...(version ? { version } : {}),
      logger: pino({ level: 'silent' }),
      browser: ['WA-MV-Backend', 'Chrome', '1.0.0'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        latestQr = qr;
        waStatus = 'qr';
        qrcode.generate(qr, { small: true });
      }
      if (connection === 'open') {
        latestQr = '';
        waStatus = 'connected';
        logger.info('WhatsApp connected for Backend API.');
      }
      if (connection === 'close') {
        waStatus = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode !== DisconnectReason.loggedOut) {
          scheduleWhatsAppReconnect();
        }
      }
    });
  } catch (err) {
    waStatus = 'disconnected';
    logger.error({ err: formatExactError(err) }, 'Failed to start WhatsApp socket.');
    scheduleWhatsAppReconnect();
  } finally {
    isStartingWa = false;
  }
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization'
  });
  res.end(JSON.stringify(body ?? {}));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk.toString('utf8');
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization'
    });
    return res.end();
  }

  const parsedUrl = new URL(req.url || '/', `http://localhost:${API_PORT}`);
  const pathname = parsedUrl.pathname;

  if (req.method === 'GET' && pathname === '/api/status') {
    return sendJson(res, 200, {
      ok: true,
      waStatus,
      hasQr: Boolean(latestQr),
      qr: latestQr,
      movieGroupJid: MOVIE_GROUP_JID,
      maxSizeGb: 2
    });
  }

  if (req.method === 'GET' && pathname === '/api/search') {
    const q = toSafeString(parsedUrl.searchParams.get('q'));
    if (!q) return sendJson(res, 400, { ok: false, error: 'Query is required', results: [] });

    try {
      const resp = await apiClient.get('/cinesubz/search', {
        params: { q, query: q, api_key: API_KEY }
      });
      const list = extractList(resp?.data).slice(0, 10).map((item, idx) => ({
        index: idx,
        title: toSafeString(item?.title) || toSafeString(item?.name) || `Movie ${idx + 1}`,
        year: toSafeString(item?.year) || '',
        rating: toSafeString(item?.rating) || '',
        quality: toSafeString(item?.quality) || '',
        poster: toSafeString(item?.poster) || toSafeString(item?.image) || toSafeString(item?.thumbnail) || '',
        url: pickUrl(item)
      }));
      return sendJson(res, 200, { ok: true, results: list });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: formatExactError(err, 'Search failed'), results: [] });
    }
  }

  if (req.method === 'GET' && pathname === '/api/movie') {
    const url = toSafeString(parsedUrl.searchParams.get('url'));
    if (!url) return sendJson(res, 400, { ok: false, error: 'Movie URL is required' });

    try {
      const resp = await apiClient.get('/cinesubz/movie', {
        params: { url, api_key: API_KEY }
      });
      const movie = extractObject(resp?.data);
      const qualities = extractQualityOptions(movie);

      return sendJson(res, 200, {
        ok: true,
        title: toSafeString(movie?.title) || 'Movie',
        rating: toSafeString(movie?.rating) || toSafeString(movie?.imdb) || 'N/A',
        year: toSafeString(movie?.year) || toSafeString(movie?.release_date) || 'N/A',
        plot: toSafeString(movie?.plot) || toSafeString(movie?.synopsis) || toSafeString(movie?.description) || '',
        poster: toSafeString(movie?.poster) || toSafeString(movie?.image) || toSafeString(movie?.thumbnail) || '',
        qualities
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: formatExactError(err, 'Failed to load movie details') });
    }
  }

  if (req.method === 'POST' && pathname === '/api/send') {
    if (!sock || waStatus !== 'connected') {
      return sendJson(res, 400, { ok: false, error: 'WhatsApp is not connected yet' });
    }

    let tempFilePath = '';
    try {
      const body = await readJsonBody(req);
      const { title, year, rating, poster, qualityLabel, qualityUrl, sizeBytes } = body || {};
      const safeUrl = toSafeString(qualityUrl);
      if (!safeUrl || !/^https?:\/\//i.test(safeUrl)) {
        return sendJson(res, 400, { ok: false, error: 'Valid quality download URL is required' });
      }

      if (Number(sizeBytes || 0) > MAX_WA_BYTES) {
        return sendJson(res, 400, { ok: false, error: 'Quality exceeds 2 GB WhatsApp limit' });
      }

      const resolved = await resolveFinalVideoUrl(safeUrl, toSafeString(qualityLabel));
      if (!resolved?.check?.ok) {
        return sendJson(res, 400, {
          ok: false,
          error: resolved?.check?.reason || 'Not a valid movie file'
        });
      }

      tempFilePath = await downloadToTempCache(resolved.url);

      const cleanTitle = toSafeString(title) || 'Movie';
      const cleanQuality = toSafeString(qualityLabel) || 'Video';
      const caption =
        `🎬 *${cleanTitle}*\n` +
        `🎞️ *Quality:* ${cleanQuality}` +
        (year ? ` | 📅 *Year:* ${toSafeString(year)}` : '') +
        (rating ? ` | ⭐ *Rating:* ${toSafeString(rating)}` : '');

      if (toSafeString(poster) && /^https?:\/\//i.test(toSafeString(poster))) {
        try {
          await sock.sendMessage(MOVIE_GROUP_JID, {
            image: { url: toSafeString(poster) },
            caption
          });
        } catch {
          try {
            await sock.sendMessage(MOVIE_GROUP_JID, { text: caption });
          } catch {}
        }
      } else {
        try {
          await sock.sendMessage(MOVIE_GROUP_JID, { text: caption });
        } catch {}
      }

      const fileName = `${cleanTitle} [${cleanQuality}].mp4`.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
      await sock.sendMessage(MOVIE_GROUP_JID, {
        document: { url: tempFilePath },
        mimetype: 'video/mp4',
        fileName,
        caption: `🎬 *${cleanTitle}* (${cleanQuality})`
      });

      return sendJson(res, 200, { ok: true, message: `Sent ${cleanTitle} (${cleanQuality}) to WhatsApp group!` });
    } catch (err) {
      return sendJson(res, 500, {
        ok: false,
        error: formatExactError(err, 'Failed to send to WhatsApp group')
      });
    } finally {
      if (tempFilePath) {
        try { fs.unlinkSync(tempFilePath); } catch {}
      }
    }
  }

  return sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(API_PORT, '0.0.0.0', () => {
  logger.info({ port: API_PORT, movieGroupJid: MOVIE_GROUP_JID }, 'Backend API listening inside index.js.');
  logDiskUsageOnStartup();
  startWhatsApp().catch(err => logger.error({ err: formatExactError(err) }, 'WhatsApp init error'));
});