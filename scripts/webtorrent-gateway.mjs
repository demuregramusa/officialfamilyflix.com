#!/usr/bin/env node
/**
 * Standalone FamilyFlix WebTorrent Media Gateway (Option B)
 *
 * Run this on ANY unfirewalled VPS / Railway / Fly.io / Docker host where
 * outbound BitTorrent TCP & UDP ports are open, then set:
 *   WEBTORRENT_GATEWAY_URL=https://gateway.familyflix.demuregram.org
 * in cPanel (`~/apps/familyflix/.env`) or Admin -> Settings.
 *
 * Endpoints:
 *   GET  /health
 *   GET  /stream?hash=<40-hex-infoHash>&src=<optional-torrent-url>&slug=<slug>
 *   HEAD /stream?hash=<40-hex-infoHash>&src=<optional-torrent-url>&slug=<slug>
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import WebTorrent from "webtorrent";

EventEmitter.defaultMaxListeners = 64;

process.on("uncaughtException", (err) => {
  console.error("[gateway] Non-fatal uncaughtException:", err?.name || "Error", err?.message || err);
});

process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : null;
  console.error("[gateway] Non-fatal unhandledRejection:", err?.name || "Rejection", err?.message || reason);
});

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const GATEWAY_TOKEN = process.env.WEBTORRENT_GATEWAY_TOKEN?.trim() || "";
const CACHE_DIR = process.env.TORRENT_CACHE_DIR || path.join(os.tmpdir(), "familyflix-gateway-torrents");
const META_DIR = path.join(CACHE_DIR, "_meta");
const MAX_ACTIVE_TORRENTS = Math.max(6, Number(process.env.MAX_ACTIVE_TORRENTS || 14));
const IDLE_EVICT_MS = Math.max(60_000, Number(process.env.TORRENT_IDLE_EVICT_MS || 4 * 60_000));
const METADATA_TIMEOUT_MS = Math.max(8_000, Number(process.env.TORRENT_METADATA_TIMEOUT_MS || 18_000));
const FIRST_CHUNK_TIMEOUT_MS = Math.max(8_000, Number(process.env.TORRENT_FIRST_CHUNK_TIMEOUT_MS || 18_000));
const MAX_DISK_CACHE_BYTES = Math.max(
  2 * 1024 * 1024 * 1024,
  Number(process.env.TORRENT_MAX_DISK_CACHE_BYTES || 55 * 1024 * 1024 * 1024),
);

const DEAD_TRACKER_PATTERNS = /publicbt\.com|istole\.it|ccc\.de|rarbg\.to|openbittorrent\.com:80|1337x|coppersurfer/i;

const TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.tracker.cl:1337/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://tracker.openbittorrent.com:6969/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://tracker.dler.org:6969/announce",
  "udp://exodus.desync.com:6969/announce",
  "udp://explodie.org:6969/announce",
  "udp://p4p.arenabg.com:1337/announce",
  "udp://tracker.therarbg.to:6969/announce",
  "udp://opentracker.io:6969/announce",
  "https://tracker.tamersunion.org:443/announce",
  "http://tracker.opentrackr.org:1337/announce",
  "wss://tracker.openwebtorrent.com",
  "wss://tracker.btorrent.xyz",
];

const client = new WebTorrent({
  maxConns: 450,
  dht: true,
  lsd: false,
  natPmp: false,
  natUpnp: false,
  utp: false,
  uploadLimit: 128 * 1024,
});

client.on("error", (err) => {
  console.error("[gateway] WebTorrent client error:", err?.message || err);
});

const pendingTorrents = new Map();
// Map<hashLower, { streamIds: Set<symbol>, lastAccessAt: number, warmUntil: number }>
const torrentActivity = new Map();
let evictedTorrentsCount = 0;

function getActivityEntry(hashLower) {
  let entry = torrentActivity.get(hashLower);
  if (!entry) {
    entry = { streamIds: new Set(), lastAccessAt: Date.now(), warmUntil: 0 };
    torrentActivity.set(hashLower, entry);
  }
  return entry;
}

function touchTorrentActivity(hashLower, warmMs = 0) {
  const entry = getActivityEntry(hashLower);
  entry.lastAccessAt = Date.now();
  if (warmMs > 0) {
    entry.warmUntil = Math.max(entry.warmUntil, Date.now() + warmMs);
  }
  return entry;
}

function acquireStreamToken(hashLower) {
  const entry = touchTorrentActivity(hashLower);
  const token = Symbol("stream");
  entry.streamIds.add(token);
  return token;
}

function releaseStreamToken(hashLower, token) {
  const entry = torrentActivity.get(hashLower);
  if (entry) {
    entry.streamIds.delete(token);
    entry.lastAccessAt = Date.now();
  }
}

function evictIdleTorrents(forceKeepBelow = MAX_ACTIVE_TORRENTS) {
  const now = Date.now();
  const candidates = client.torrents
    .map((t) => {
      const h = (t.infoHash || "").toLowerCase();
      const act = torrentActivity.get(h);
      return {
        hash: h,
        activeStreams: act ? act.streamIds.size : 0,
        lastAccessAt: act ? act.lastAccessAt : 0,
        warmUntil: act ? act.warmUntil : 0,
      };
    })
    .filter((entry) => entry.hash && entry.activeStreams === 0 && !pendingTorrents.has(entry.hash))
    .sort((a, b) => a.lastAccessAt - b.lastAccessAt);

  for (const entry of candidates) {
    const expired = now - entry.lastAccessAt > IDLE_EVICT_MS && now > entry.warmUntil;
    const overCap = client.torrents.length >= forceKeepBelow && now > entry.warmUntil;
    const hardOverCap = client.torrents.length >= forceKeepBelow + 4;
    if (!expired && !overCap && !hardOverCap) break;
    try {
      // Preserve downloaded video pieces on NVMe SSD so subsequent plays start instantaneously!
      client.remove(entry.hash, { destroyStore: false }, () => {});
      torrentActivity.delete(entry.hash);
      evictedTorrentsCount += 1;
    } catch {}
  }
}

async function getDirSize(dirPath) {
  let total = 0;
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        total += await getDirSize(full);
      } else if (ent.isFile()) {
        const st = await fs.promises.stat(full).catch(() => null);
        if (st) total += st.size;
      }
    }
  } catch {}
  return total;
}

let diskPruneRunning = false;
async function pruneDiskCacheIfNeeded() {
  if (diskPruneRunning) return;
  diskPruneRunning = true;
  try {
    const entries = await fs.promises.readdir(CACHE_DIR, { withFileTypes: true }).catch(() => []);
    const activeNames = new Set(client.torrents.map((t) => t.name).filter(Boolean));
    const dirs = [];
    let totalBytes = 0;
    for (const ent of entries) {
      if (ent.name === "_meta" || !ent.isDirectory()) continue;
      const full = path.join(CACHE_DIR, ent.name);
      const st = await fs.promises.stat(full).catch(() => null);
      if (!st) continue;
      const sz = await getDirSize(full);
      totalBytes += sz;
      if (!activeNames.has(ent.name)) {
        dirs.push({ full, mtimeMs: st.mtimeMs, sz });
      }
    }
    if (totalBytes <= MAX_DISK_CACHE_BYTES) return;
    dirs.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const dir of dirs) {
      if (totalBytes <= MAX_DISK_CACHE_BYTES * 0.85) break;
      await fs.promises.rm(dir.full, { recursive: true, force: true }).catch(() => {});
      totalBytes -= dir.sz;
    }
  } catch {}
  finally {
    diskPruneRunning = false;
  }
}

const evictionInterval = setInterval(() => evictIdleTorrents(MAX_ACTIVE_TORRENTS), 30_000);
evictionInterval.unref?.();
const diskPruneInterval = setInterval(() => { void pruneDiskCacheIfNeeded(); }, 5 * 60_000);
diskPruneInterval.unref?.();

function isValidHash(v) {
  return typeof v === "string" && /^[a-f0-9]{40}$/i.test(v);
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix < 1) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Number(m[2]) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
    return null;
  }
  return { start, end: Math.min(end, size - 1), partial: true };
}

function pickVideoFile(torrent) {
  const files = (torrent.files || []).filter((f) => f.length > 0);
  const native = files
    .filter((f) => /\.(mp4|m4v|webm|mov)$/i.test(f.name))
    .sort((a, b) => b.length - a.length);
  if (native.length > 0) return native[0];
  const anyVideo = files
    .filter((f) => /\.(mkv|avi|ts|mpeg|mpg|flv|wmv)$/i.test(f.name))
    .sort((a, b) => b.length - a.length);
  return anyVideo[0] || null;
}

function contentTypeForFilename(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".mkv")) return "video/x-matroska";
  if (lower.endsWith(".avi")) return "video/x-msvideo";
  return "video/mp4";
}

function filterAndMergeTrackers(torrent) {
  try {
    const existing = Array.isArray(torrent.announce) ? torrent.announce : [];
    const clean = existing.filter((tr) => typeof tr === "string" && !DEAD_TRACKER_PATTERNS.test(tr));
    const merged = Array.from(new Set([...TRACKERS, ...clean]));
    torrent.announce = merged;
    if (torrent.discovery?.tracker?.announce) {
      torrent.discovery.tracker.announce = merged;
    }
  } catch {}
}

function selectHeadAndMoov(torrent, file, byteStart = 0, lookaheadPieces = 8) {
  try {
    const pieceLen = torrent.pieceLength || 1048576;
    const offset = file.offset || 0;
    const lastFilePiece = Math.max(
      0,
      Math.min((torrent.pieces?.length || 1) - 1, Math.floor((offset + Math.max(0, file.length - 1)) / pieceLen)),
    );
    const startP = Math.max(0, Math.floor((offset + byteStart) / pieceLen));
    const endP = Math.min(lastFilePiece, startP + lookaheadPieces);
    torrent.select(startP, endP, 10);
    torrent.critical?.(startP, Math.min(endP, startP + 2));
    if (byteStart === 0 && lastFilePiece > endP) {
      // Keep the tail 1-2 pieces prioritized for MP4 moov atoms located at end-of-file
      torrent.select(Math.max(0, lastFilePiece - 1), lastFilePiece, 9);
    }
  } catch {}
}

function waitForExistingTorrent(existing, hashLower) {
  return new Promise((resolve, reject) => {
    if (existing.files && existing.files.length > 0) {
      filterAndMergeTrackers(existing);
      resolve(existing);
      return;
    }
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      existing.removeListener?.("ready", onReady);
      existing.removeListener?.("metadata", onReady);
      existing.removeListener?.("error", onErr);
      fn(val);
    };
    const onReady = () => {
      if (existing.files && existing.files.length > 0) {
        filterAndMergeTrackers(existing);
        finish(resolve, existing);
      }
    };
    const onErr = (err) => finish(reject, err);
    const timer = setTimeout(() => {
      const act = torrentActivity.get(hashLower);
      const activeCount = act ? act.streamIds.size : 0;
      if ((existing.files?.length || 0) === 0 && (existing.numPeers || 0) === 0 && activeCount === 0) {
        try {
          client.remove(hashLower, { destroyStore: true }, () => {});
          torrentActivity.delete(hashLower);
        } catch {}
      }
      finish(reject, new Error("Timed out waiting for torrent metadata."));
    }, METADATA_TIMEOUT_MS);
    existing.on?.("ready", onReady);
    existing.on?.("metadata", onReady);
    existing.once?.("error", onErr);
  });
}

async function getOrAddTorrent(infoHash, sourceUrl, warmMs = 0) {
  const hashLower = infoHash.toLowerCase();
  touchTorrentActivity(hashLower, warmMs);
  const existing = client.torrents.find((t) => t.infoHash.toLowerCase() === hashLower);
  if (existing && existing.files.length > 0) {
    filterAndMergeTrackers(existing);
    return existing;
  }
  if (pendingTorrents.has(hashLower)) return pendingTorrents.get(hashLower);
  if (existing) {
    const pExisting = waitForExistingTorrent(existing, hashLower).finally(() => {
      pendingTorrents.delete(hashLower);
    });
    pendingTorrents.set(hashLower, pExisting);
    return pExisting;
  }

  evictIdleTorrents(MAX_ACTIVE_TORRENTS);

  const p = (async () => {
    await mkdir(CACHE_DIR, { recursive: true });
    await mkdir(META_DIR, { recursive: true });
    const metaUpper = path.join(META_DIR, `${infoHash.toUpperCase()}.torrent`);
    const cachedUpper = path.join(CACHE_DIR, `${infoHash.toUpperCase()}.torrent`);
    const cachedLower = path.join(CACHE_DIR, `${hashLower}.torrent`);
    let torrentBuf = null;
    try {
      for (const candidatePath of [metaUpper, cachedUpper, cachedLower]) {
        if (fs.existsSync(candidatePath)) {
          torrentBuf = fs.readFileSync(candidatePath);
          break;
        }
      }
    } catch {}

    if (!torrentBuf && sourceUrl && /^https?:\/\//i.test(sourceUrl)) {
      try {
        const res = await fetch(sourceUrl, {
          signal: AbortSignal.timeout(4000),
          headers: { "User-Agent": "Mozilla/5.0", Referer: "https://yts.pw/" },
        });
        if (res.ok) {
          const ab = await res.arrayBuffer();
          if (ab.byteLength > 100) {
            torrentBuf = Buffer.from(ab);
            fs.writeFileSync(metaUpper, torrentBuf);
          }
        }
      } catch {}
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            const stuck = client.torrents.find((t) => t.infoHash.toLowerCase() === hashLower);
            const act = torrentActivity.get(hashLower);
            const activeCount = act ? act.streamIds.size : 0;
            if (stuck && (stuck.files?.length || 0) === 0 && (stuck.downloaded || 0) === 0 && (stuck.numPeers || 0) === 0 && activeCount === 0) {
              client.remove(hashLower, { destroyStore: true }, () => {});
              torrentActivity.delete(hashLower);
            }
          } catch {}
          reject(new Error("Timed out waiting for torrent metadata."));
        }
      }, METADATA_TIMEOUT_MS);

      const trackerQuery = TRACKERS.map((tr) => `&tr=${encodeURIComponent(tr)}`).join("");
      const target = torrentBuf || `magnet:?xt=urn:btih:${hashLower}${trackerQuery}`;
      const torrent = client.add(
        target,
        { path: CACHE_DIR, deselect: true, strategy: "sequential", announce: TRACKERS },
        (readyTorrent) => {
          filterAndMergeTrackers(readyTorrent);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(readyTorrent);
        },
      );
      torrent.setMaxListeners?.(64);
      torrent.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      if (torrent.files.length > 0 && !settled) {
        filterAndMergeTrackers(torrent);
        settled = true;
        clearTimeout(timer);
        resolve(torrent);
      }
    });
  })().finally(() => {
    pendingTorrents.delete(hashLower);
  });

  pendingTorrents.set(hashLower, p);
  return p;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/" || url.pathname === "/health" || url.pathname === "/api/health") {
    let activeStreamsTotal = 0;
    for (const v of torrentActivity.values()) activeStreamsTotal += v.streamIds.size;
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "familyflix-webtorrent-gateway",
        domain: process.env.GATEWAY_DOMAIN || req.headers.host || "gateway.familyflix.demuregram.org",
        activeTorrents: client.torrents.length,
        activeStreams: activeStreamsTotal,
        evictedTorrents: evictedTorrentsCount,
        totalPeers: client.torrents.reduce((s, t) => s + (t.numPeers || 0), 0),
        downloadSpeedBytesPerSec: Math.round(client.downloadSpeed || 0),
      }),
    );
    return;
  }

  if (GATEWAY_TOKEN && req.headers["x-gateway-token"] !== GATEWAY_TOKEN) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized gateway token." }));
    return;
  }

  if (url.pathname === "/warm") {
    const hash = url.searchParams.get("hash") || "";
    const src = url.searchParams.get("src") || "";
    if (!isValidHash(hash)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Valid 40-char hex infoHash (?hash=...) is required." }));
      return;
    }
    const hashLower = hash.toLowerCase();
    touchTorrentActivity(hashLower, 90_000);
    const warmPromise = getOrAddTorrent(hash, src, 90_000)
      .then((torrent) => {
        const file = pickVideoFile(torrent);
        if (file) selectHeadAndMoov(torrent, file, 0, 6);
        return torrent;
      })
      .catch(() => null);

    // Return fast (~250ms max wait if metadata is instant) so caller never blocks
    const torrent = await Promise.race([
      warmPromise,
      new Promise((r) => setTimeout(() => r(client.torrents.find((t) => t.infoHash.toLowerCase() === hashLower) || null), 250)),
    ]);
    const file = torrent ? pickVideoFile(torrent) : null;
    let piece0Ready = false;
    if (torrent && file) {
      const pieceLen = torrent.pieceLength || 1048576;
      const startP = Math.max(0, Math.floor((file.offset || 0) / pieceLen));
      piece0Ready = Boolean(torrent.bitfield?.get?.(startP));
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: true,
        hash: hashLower,
        ready: Boolean(file),
        piece0Ready,
        peers: torrent?.numPeers || 0,
        downloaded: torrent?.downloaded || 0,
      }),
    );
    return;
  }

  if (url.pathname === "/stream" || /^\/api\/playback\/[^/]+(?:\/episodes\/[^/]+)?\/media$/.test(url.pathname)) {
    const hash = url.searchParams.get("hash") || "";
    const src = url.searchParams.get("src") || "";
    const slug = url.searchParams.get("slug") || "video";
    const reqTimeoutRaw = Number(url.searchParams.get("timeoutMs") || FIRST_CHUNK_TIMEOUT_MS);
    const chunkTimeoutMs = Number.isFinite(reqTimeoutRaw)
      ? Math.max(5_000, Math.min(45_000, reqTimeoutRaw))
      : FIRST_CHUNK_TIMEOUT_MS;

    if (!isValidHash(hash)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Valid 40-char hex infoHash (?hash=...) is required." }));
      return;
    }

    const hashLower = hash.toLowerCase();
    let streamToken = null;
    let activeReadStream = null;
    const releaseStream = () => {
      if (streamToken) {
        const tok = streamToken;
        streamToken = null;
        releaseStreamToken(hashLower, tok);
      }
    };
    const cleanupAll = () => {
      releaseStream();
      if (activeReadStream && !activeReadStream.destroyed) {
        try { activeReadStream.destroy(); } catch {}
      }
      activeReadStream = null;
    };

    res.once("close", cleanupAll);
    res.once("finish", releaseStream);
    req.once("aborted", cleanupAll);

    try {
      const torrent = await getOrAddTorrent(hash, src);
      const file = pickVideoFile(torrent);
      if (!file) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "No video file found inside torrent." }));
        return;
      }

      const range = parseRange(req.headers.range, file.length);
      if (!range) {
        res.writeHead(416, { "Content-Range": `bytes */${file.length}` });
        res.end();
        return;
      }

      selectHeadAndMoov(torrent, file, range.start, 8);

      const contentLength = range.end - range.start + 1;
      const extMatch = /\.([a-z0-9]{2,5})$/i.exec(file.name || "");
      const outExt = extMatch ? extMatch[1].toLowerCase() : "mp4";
      const headers = {
        "Accept-Ranges": "bytes",
        "Content-Type": contentTypeForFilename(file.name),
        "Content-Length": String(contentLength),
        "Cache-Control": "private, no-store",
        "Content-Disposition": `inline; filename="familyflix-${slug}.${outExt}"`,
      };
      if (range.partial) {
        headers["Content-Range"] = `bytes ${range.start}-${range.end}/${file.length}`;
      }

      if (req.method === "HEAD") {
        touchTorrentActivity(hashLower, 60_000);
        res.writeHead(range.partial ? 206 : 200, headers);
        res.end();
        return;
      }

      streamToken = acquireStreamToken(hashLower);
      const stream = file.createReadStream({ start: range.start, end: range.end });
      activeReadStream = stream;

      const firstChunk = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          try { stream.destroy(); } catch {}
          reject(new Error(`No BitTorrent peer data received within ${chunkTimeoutMs}ms (peers=${torrent.numPeers}).`));
        }, chunkTimeoutMs);
        const onData = (chunk) => {
          if (settled) return;
          settled = true;
          stream.pause();
          cleanup();
          resolve(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        };
        const onEnd = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(null);
        };
        const onError = (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        const onClosedEarly = () => {
          if (settled) return;
          settled = true;
          cleanup();
          try { stream.destroy(); } catch {}
          reject(new Error("Client closed connection."));
        };
        const cleanup = () => {
          clearTimeout(timer);
          stream.removeListener("data", onData);
          stream.removeListener("end", onEnd);
          stream.removeListener("error", onError);
          req.removeListener("aborted", onClosedEarly);
          res.removeListener("close", onClosedEarly);
        };
        if (res.destroyed || req.destroyed) {
          onClosedEarly();
          return;
        }
        stream.on("data", onData);
        stream.once("end", onEnd);
        stream.once("error", onError);
        req.once("aborted", onClosedEarly);
        res.once("close", onClosedEarly);
      });

      if (res.destroyed || res.writableEnded) {
        cleanupAll();
        return;
      }

      res.writeHead(range.partial ? 206 : 200, headers);
      if (firstChunk && firstChunk.length > 0) {
        res.write(firstChunk);
      }

      const firstLen = firstChunk ? firstChunk.length : 0;
      if (firstChunk === null || firstLen >= contentLength || stream.readableEnded || stream.destroyed) {
        cleanupAll();
        res.end();
        return;
      }

      stream.once("error", (err) => {
        cleanupAll();
        if (!res.headersSent) res.writeHead(503);
        try { res.destroy(err); } catch {}
      });
      stream.once("end", releaseStream);
      stream.once("close", releaseStream);
      stream.resume();
      stream.pipe(res);
    } catch (err) {
      cleanupAll();
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err?.message || "Torrent stream failed." }));
      }
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, HOST, () => {
  console.log(`[gateway] FamilyFlix WebTorrent Media Gateway listening on http://${HOST}:${PORT}`);
});
