import axios from "axios";
import {
  searchCineSubzApi,
  fetchCineSubzMovieApi,
  resolveCineSubzDownloadApi,
} from "./cinesubz.js";

const pendingMvSearches = new Map();
const MV_TTL_MS = 10 * 60 * 1000;
const MAX_DOC_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_BUFFER_BYTES = 180 * 1024 * 1024;

function extractList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["results", "data", "movies", "items", "search_results"]) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function extractObject(payload) {
  if (!payload || typeof payload !== "object") return {};
  if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    return payload.data;
  }
  if (payload.movie && typeof payload.movie === "object") {
    return payload.movie;
  }
  return payload;
}

function toSafeString(val) {
  return typeof val === "string" ? val.trim() : "";
}

function pickUrl(obj) {
  if (!obj) return "";
  if (typeof obj === "string") return obj.trim();
  if (typeof obj !== "object") return "";

  const candidates = [
    obj.url,
    obj.link,
    obj.dl_url,
    obj.download_url,
    obj.direct_link,
    obj.stream_url,
    obj.file_url,
    obj.download,
    obj.href,
  ];

  for (const c of candidates) {
    const str = toSafeString(c);
    if (str) return str;
  }
  return "";
}

function parseSizeBytes(text = "") {
  const str = typeof text === "string" ? text : String(text || "");
  const match = str.match(/(\d+(?:\.\d+)?)\s*(TB|TiB|GB|GiB|MB|MiB)/i);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (unit.startsWith("t")) return Math.round(num * 1024 * 1024 * 1024 * 1024);
  if (unit.startsWith("g")) return Math.round(num * 1024 * 1024 * 1024);
  return Math.round(num * 1024 * 1024);
}

function qualityScore(label = "", estBytes = 0) {
  const s = String(label || "").toLowerCase();

  if (estBytes > MAX_DOC_BYTES) return -200;

  // 1st priority: 720p
  if (/\b720p?\b/.test(s)) return 250;

  // 2nd priority: 480p
  if (/\b480p?\b/.test(s)) return 200;

  // 3rd priority: 360p / SD / smaller qualities
  if (
    /\b(360p?|240p?|sd|cam|ts|web-?dl|webrip|dvdrip|hdrip)\b/.test(s) &&
    !/\b(1080p?|fhd|2160p?|4k|uhd)\b/.test(s)
  ) {
    return 160;
  }

  // Generic HD (excluding 1080p/4K)
  if (/\bhd\b/.test(s) && !/\b(1080p?|fhd|2160p?|4k|uhd)\b/.test(s)) {
    return 140;
  }

  // Lower priority for 1080p / 4K so 720p/480p/smaller are tried first
  if (/\b(1080p?|fhd)\b/.test(s)) return 40;
  if (/\b(2160p?|4k|uhd)\b/.test(s)) return 10;

  return 110;
}

function isNonVideoPageUrl(url = "") {
  return /\.(?:jpg|jpeg|png|gif|webp|svg|css|js|html|htm|php)(?:\?|$)/i.test(String(url || ""));
}

function collectDownloadCandidates(movieObj) {
  const candidates = [];
  const visited = new WeakSet();

  function walk(node, hint = "") {
    if (!node) return;

    if (typeof node === "string") {
      const trimmed = node.trim();
      if (/^https?:\/\//i.test(trimmed) && !isNonVideoPageUrl(trimmed)) {
        const estBytes = parseSizeBytes(hint);
        candidates.push({
          url: trimmed,
          quality: String(hint || "").trim(),
          score: qualityScore(hint, estBytes),
          estBytes,
        });
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item, hint);
      return;
    }

    if (typeof node === "object") {
      if (visited.has(node)) return;
      visited.add(node);

      const label = [
        hint,
        node.quality,
        node.label,
        node.name,
        node.title,
        node.size,
        node.server,
        node.resolution,
        node.type,
      ]
        .filter((v) => typeof v === "string" || typeof v === "number")
        .map((v) => String(v))
        .join(" ")
        .trim();

      const estBytes = parseSizeBytes(label);
      const directUrl = pickUrl(node);
      if (/^https?:\/\//i.test(directUrl) && !isNonVideoPageUrl(directUrl)) {
        candidates.push({
          url: directUrl,
          quality: label,
          score: qualityScore(label, estBytes),
          estBytes,
        });
      }

      for (const [k, v] of Object.entries(node)) {
        if (["poster", "image", "thumbnail", "cover", "backdrop", "banner"].includes(k.toLowerCase())) {
          continue;
        }
        walk(v, `${label} ${k}`.trim());
      }
    }
  }

  walk(movieObj);

  const unique = [];
  for (const item of candidates) {
    if (!unique.some((u) => u.url === item.url)) unique.push(item);
  }

  unique.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (a.estBytes || Number.MAX_SAFE_INTEGER) - (b.estBytes || Number.MAX_SAFE_INTEGER);
  });

  return unique.slice(0, 20);
}

async function inspectUrl(url) {
  let res;
  try {
    res = await axios.get(url, {
      responseType: "stream",
      timeout: 20000,
      maxRedirects: 8,
      headers: {
        Range: "bytes=0-0",
        Accept: "video/*,application/octet-stream;q=0.9,*/*;q=0.1",
      },
      validateStatus: (s) => s >= 200 && s < 400,
    });

    const h = res.headers || {};
    const ct = String(h["content-type"] || "").split(";")[0].trim().toLowerCase();
    const cr = String(h["content-range"] || "");
    const rangeTotal = Number(cr.match(/\/(\d+)$/)?.[1] || 0);
    const cl = Number(h["content-length"] || 0);
    const bytes = rangeTotal || (res.status === 206 ? 0 : cl);

    res.data?.on?.("error", () => {});
    res.data?.destroy?.();

    const isVideo =
      ct.startsWith("video/") ||
      ct === "application/octet-stream" ||
      ct === "binary/octet-stream";

    if (!isVideo) return { ok: false, reason: `Not a direct video (${ct || "unknown"})`, bytes };
    if (bytes > 0 && bytes < 1_000_000) return { ok: false, reason: "File too small", bytes };
    if (bytes > MAX_DOC_BYTES) return { ok: false, reason: "File exceeds 2GB limit", bytes };

    return { ok: true, bytes };
  } catch (err) {
    res?.data?.on?.("error", () => {});
    res?.data?.destroy?.();
    return { ok: false, reason: err?.message || "Failed to inspect link", bytes: 0 };
  }
}

function detectQualityTag(label = "") {
  const s = String(label || "").toLowerCase();
  if (/\b720p?\b/.test(s)) return "720p";
  if (/\b480p?\b/.test(s)) return "480p";
  if (/\b360p?\b/.test(s)) return "360p";
  if (/\b1080p?\b/.test(s)) return "1080p";
  return String(label || "").trim() || "Auto";
}

function extractResolvedUrls(resolvedPayload, fallbackUrl) {
  const urls = [];
  const obj = extractObject(resolvedPayload);

  function scan(val) {
    if (!val) return;
    if (typeof val === "string") {
      const t = val.trim();
      if (/^https?:\/\//i.test(t) && !isNonVideoPageUrl(t) && !urls.includes(t)) {
        urls.push(t);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) scan(item);
      return;
    }
    if (typeof val === "object") {
      for (const v of Object.values(val)) scan(v);
    }
  }

  const primary = pickUrl(obj);
  if (/^https?:\/\//i.test(primary) && !isNonVideoPageUrl(primary)) urls.push(primary);
  scan(obj);

  const safeFallback = toSafeString(fallbackUrl);
  if (safeFallback && /^https?:\/\//i.test(safeFallback) && !urls.includes(safeFallback)) {
    urls.push(safeFallback);
  }
  return urls;
}

async function resolveAndSendVideo(sock, destJid, title, candidates, requesterJid, logger) {
  let lastReason = "no usable 720p or smaller video link found";

  for (const cand of candidates) {
    if (cand.estBytes > MAX_DOC_BYTES) {
      lastReason = `${cand.quality || "file"} size too large`;
      continue;
    }

    let resolvedData = null;
    try {
      resolvedData = await resolveCineSubzDownloadApi(cand.url, cand.quality);
    } catch {
      resolvedData = null;
    }

    const possibleUrls = extractResolvedUrls(resolvedData, cand.url);

    for (const directUrl of possibleUrls) {
      const check = await inspectUrl(directUrl);
      if (!check.ok) {
        lastReason = `${cand.quality || "link"}: ${check.reason}`;
        continue;
      }

      const qualityTag = detectQualityTag(cand.quality);
      const cleanBase = String(title || "Movie").replace(/[\\/:*?"<>|]/g, "_").slice(0, 100);
      const fileName = `${cleanBase} [${qualityTag}].mp4`;
      const caption =
        `🎬 *${title}* (*${qualityTag}*)\n` +
        (requesterJid ? `👤 Requested by @${requesterJid.split("@")[0].split(":")[0]}` : "");
      const mentionOpt = requesterJid ? { mentions: [requesterJid] } : {};

      // Send directly via URL without touching disk (avoids ENOSPC)
      try {
        await sock.sendMessage(destJid, {
          document: { url: directUrl },
          mimetype: "video/mp4",
          fileName,
          caption,
          ...mentionOpt,
        });
        return { sent: true, qualityUsed: qualityTag };
      } catch (urlErr) {
        logger?.warn?.({ err: urlErr?.message || String(urlErr) }, "Direct URL send failed");
        const knownBytes = check.bytes || cand.estBytes || 0;
        if (knownBytes > 0 && knownBytes <= MAX_BUFFER_BYTES) {
          try {
            const bufRes = await axios.get(directUrl, {
              responseType: "arraybuffer",
              timeout: 120000,
              maxRedirects: 8,
              maxContentLength: MAX_BUFFER_BYTES,
              maxBodyLength: MAX_BUFFER_BYTES,
            });
            await sock.sendMessage(destJid, {
              document: Buffer.from(bufRes.data),
              mimetype: "video/mp4",
              fileName,
              caption,
              ...mentionOpt,
            });
            return { sent: true, qualityUsed: qualityTag };
          } catch (bufErr) {
            lastReason = `${qualityTag}: ${bufErr?.message || urlErr?.message || "WA bad-request"}`;
          }
        } else {
          lastReason = `${qualityTag}: ${urlErr?.message || "WA bad-request (file too large for direct URL)"}`;
        }
      }
    }
  }

  return { sent: false, reason: lastReason };
}

export async function handleMvMessage(sock, {
  message,
  jid,
  text,
  contextInfo,
  requesterJid,
  movieGroupJid,
  dailyLimit = 4,
  getUsage,
  reserveSlot,
  releaseSlot,
  recordDelivered,
  logger,
}) {
  if (!jid || !text) return false;

  const quotedId = contextInfo?.stanzaId;

  // 1. Reply with number 1-5 to fetch details & send 720p (auto-fallback to smaller quality)
  if (quotedId && /^[1-5]$/.test(text.trim()) && pendingMvSearches.has(quotedId)) {
    const searchData = pendingMvSearches.get(quotedId);
    if (Date.now() > searchData.expiresAt) {
      pendingMvSearches.delete(quotedId);
      await sock.sendMessage(jid, { text: "⌛ Search expired. Send the movie name again." }, { quoted: message });
      return true;
    }

    if (searchData.requesterJid && requesterJid && searchData.requesterJid !== requesterJid) {
      await sock.sendMessage(jid, { text: "⚠️ Only the requester can select a movie." }, { quoted: message });
      return true;
    }

    const idx = parseInt(text.trim(), 10) - 1;
    const chosen = searchData.movies[idx];
    if (!chosen) return true;

    const slot = reserveSlot ? reserveSlot(requesterJid) : { allowed: true, key: "" };
    if (!slot.allowed) {
      await sock.sendMessage(
        jid,
        {
          text:
            slot.reason === "limit"
              ? `⛔ Daily limit (${dailyLimit}) reached. Resets at 12:00 AM Sri Lanka time.`
              : "⏳ Another movie is currently sending. Please wait.",
        },
        { quoted: message }
      );
      return true;
    }

    pendingMvSearches.delete(quotedId);
    const destJid = movieGroupJid || jid;

    try {
      const movieTitle = toSafeString(chosen.title) || toSafeString(chosen.name) || "Movie";
      await sock.sendMessage(
        jid,
        { text: `🔎 Fetching *${movieTitle}* (trying 720p first, auto-switching if larger)...` },
        { quoted: message }
      );

      const movieUrl = pickUrl(chosen);
      const rawMovie = await fetchCineSubzMovieApi(movieUrl);
      const movieObj = extractObject(rawMovie);

      const title = toSafeString(movieObj.title) || movieTitle;
      const rating = toSafeString(movieObj.rating) || toSafeString(movieObj.imdb) || toSafeString(chosen.rating) || "N/A";
      const year = toSafeString(movieObj.year) || toSafeString(movieObj.release_date) || toSafeString(chosen.year) || "N/A";
      const plot = toSafeString(movieObj.plot) || toSafeString(movieObj.synopsis) || toSafeString(movieObj.description) || "";
      const poster =
        toSafeString(movieObj.poster) ||
        toSafeString(movieObj.image) ||
        toSafeString(movieObj.thumbnail) ||
        toSafeString(chosen.image) ||
        toSafeString(chosen.poster) ||
        "";

      const caption =
        `🎬 *${title}*\n` +
        `⭐ *Rating:* ${rating} | 📅 *Year:* ${year}` +
        (plot ? `\n\n📝 ${plot.slice(0, 450)}${plot.length > 450 ? "..." : ""}` : "") +
        (requesterJid ? `\n\n👤 Requested by @${requesterJid.split("@")[0].split(":")[0]}` : "");

      const mentionOpt = requesterJid ? { mentions: [requesterJid] } : {};

      if (poster && /^https?:\/\//i.test(poster)) {
        try {
          await sock.sendMessage(destJid, { image: { url: poster }, caption, ...mentionOpt });
        } catch {
          await sock.sendMessage(destJid, { text: caption, ...mentionOpt });
        }
      } else {
        await sock.sendMessage(destJid, { text: caption, ...mentionOpt });
      }

      const candidates = collectDownloadCandidates(movieObj);
      const dlResult = await resolveAndSendVideo(sock, destJid, title, candidates, requesterJid, logger);

      if (dlResult.sent) {
        const usage = recordDelivered ? recordDelivered(requesterJid) : { count: 1 };
        await sock.sendMessage(
          jid,
          {
            text: `✅ *${title}* (*${dlResult.qualityUsed}*) sent!\n🎟️ Today: ${usage.count}/${dailyLimit}`,
          },
          { quoted: message }
        );
      } else {
        await sock.sendMessage(
          jid,
          {
            text: `⚠️ Details sent, but video could not be sent (${dlResult.reason}). Daily limit not used.`,
          },
          { quoted: message }
        );
      }
    } catch (err) {
      logger?.warn?.({ err: err?.message || String(err) }, "CineSubz movie fetch/send error");
      await sock.sendMessage(jid, { text: `⚠️ Error: ${err?.message || String(err)}` }, { quoted: message });
    } finally {
      if (releaseSlot) releaseSlot(slot.key);
    }
    return true;
  }

  // 2. Direct movie name search (no .mv needed)
  const cleanQuery = text.replace(/^[.!/]mv\s+/i, "").trim();
  if (!cleanQuery || /^\d+$/.test(cleanQuery) || cleanQuery.length < 2 || cleanQuery.length > 100) {
    return false;
  }

  const usage = getUsage ? getUsage(requesterJid) : { count: 0 };
  if (usage.count >= dailyLimit) {
    await sock.sendMessage(
      jid,
      {
        text: `⛔ You have already received ${dailyLimit} movies today. Limit resets at 12:00 AM Sri Lanka time.`,
      },
      { quoted: message }
    );
    return true;
  }

  await sock.sendMessage(jid, { text: `🔍 Searching *${cleanQuery}*...` }, { quoted: message });

  try {
    const raw = await searchCineSubzApi(cleanQuery);
    const list = extractList(raw).slice(0, 5);

    if (!list.length) {
      await sock.sendMessage(
        jid,
        { text: `😕 No matching titles found for *${cleanQuery}*.` },
        { quoted: message }
      );
      return true;
    }

    const lines = ["🎬 *CINESUBZ SEARCH*", "", `🔎 Query: *${cleanQuery}*`, ""];
    list.forEach((m, i) => {
      const t = toSafeString(m.title) || toSafeString(m.name) || `Movie ${i + 1}`;
      const yr = m.year ? ` (${toSafeString(m.year)})` : "";
      const rt = m.rating && m.rating !== "N/A" ? ` ⭐${toSafeString(m.rating)}` : "";
      lines.push(`*${i + 1}.* ${t}${yr}${rt}`);
    });
    lines.push("", "↩️ *Reply to THIS message with a number (1–5)*.");

    const sentMsg = await sock.sendMessage(jid, { text: lines.join("\n") }, { quoted: message });
    if (sentMsg?.key?.id) {
      pendingMvSearches.set(sentMsg.key.id, {
        movies: list,
        requesterJid,
        expiresAt: Date.now() + MV_TTL_MS,
      });
    }
  } catch (err) {
    logger?.warn?.({ err: err?.message || String(err) }, "CineSubz search error");
    await sock.sendMessage(jid, { text: `⚠️ Search failed: ${err?.message || String(err)}` }, { quoted: message });
  }

  return true;
}