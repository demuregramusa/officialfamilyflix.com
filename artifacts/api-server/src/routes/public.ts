import { Router } from "express";
import {
  GetPublicTitleParams,
  GetPlaybackParams,
  GetEpisodePlaybackParams,
  GetEpisodePlaybackProgressParams,
  ListPublicTitlesQueryParams,
  GetPlaybackProgressParams,
  SaveEpisodePlaybackProgressBody,
  SaveEpisodePlaybackProgressParams,
  SavePlaybackProgressBody,
  SavePlaybackProgressParams,
} from "@workspace/api-zod";
import { db, movies, playbackProgress, seriesEpisodes, siteSettings, importedTorrentSources } from "@workspace/db";
import { getCatalogRows, getEpisodePlaybackForRow, getPlaybackForRow, getPublicCatalogRowBySlug, toPublicTitle, toPublicTitleDetail } from "../lib/catalog";
import { catalogService } from "../lib/catalog-service";
import { validatePublicHttpUrl } from "../lib/rights";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  openApprovedTorrentMedia,
  parseSingleByteRange,
  setTorrentClientErrorHandler,
  stopTorrentSourceStreams,
} from "../lib/torrent-playback";
import { logger } from "../lib/logger";
import { isTorrentPlaybackEligible } from "../lib/torrent-source-policy.mjs";
import { getRequestSession, requireSession } from "../lib/auth-middleware";
import { generateHumanSpeech } from "../lib/tts-service";
import { isUserPremiumSubscriberAsync } from "./user";

setTorrentClientErrorHandler((error) => {
  logger.error({ err: error }, "Torrent client reported an error");
});

const router = Router();

async function resolveWebTorrentGatewayUrl(): Promise<string | null> {
  const envUrl = process.env.WEBTORRENT_GATEWAY_URL?.trim().replace(/\/+$/, "");
  if (envUrl && /^https?:\/\//i.test(envUrl)) return envUrl;
  try {
    const [row] = await db.select().from(siteSettings).where(eq(siteSettings.id, "default")).limit(1);
    const val = row?.value as Record<string, unknown> | undefined;
    const dbUrl = typeof val?.webtorrentGatewayUrl === "string" ? val.webtorrentGatewayUrl.trim().replace(/\/+$/, "") : "";
    if (dbUrl && /^https?:\/\//i.test(dbUrl)) return dbUrl;
  } catch {}
  return null;
}

async function serveTorrentMedia(
  request: import("express").Request,
  response: import("express").Response,
  slug: string,
  headOnly = false,
  episodeId?: string,
): Promise<void> {
  const wantsDownload =
    request.query.download === "1" ||
    request.query.download === "true" ||
    request.query.dl === "1" ||
    request.query.disposition === "attachment";

  if (wantsDownload) {
    const session = await getRequestSession(request).catch(() => null);
    const isPaid = await isUserPremiumSubscriberAsync(session?.user?.id, session?.user?.email, session?.user?.role);
    if (!isPaid) {
      response.status(403).json({
        error: "Offline video downloads are disabled on free accounts. Upgrade to FamilyFlix VIP to unlock downloads.",
        code: "PAID_TIER_REQUIRED",
      });
      return;
    }
  }

  const row = await getPublicCatalogRowBySlug(slug);
  const expectedUrl = episodeId
    ? `/api/playback/${encodeURIComponent(slug)}/episodes/${encodeURIComponent(episodeId)}/media`
    : `/api/playback/${encodeURIComponent(slug)}/media`;
  if (!row || !row.torrent) {
    response.status(404).json({ error: "This torrent-backed title is not available." });
    return;
  }
  const playback = episodeId
    ? await getEpisodePlaybackForRow(row, episodeId)
    : await getPlaybackForRow(row);
  if (!playback || playback.url !== expectedUrl) {
    response.status(403).json({ error: "This torrent source is not currently approved for playback." });
    return;
  }

  const [source] = await db.select().from(importedTorrentSources)
    .where(eq(importedTorrentSources.id, row.torrent.id))
    .limit(1);
  if (
    !source ||
    source.playbackStatus !== "active" ||
    source.rightsStatus !== "approved"
  ) {
    response.status(403).json({ error: "This torrent source is not currently active." });
    return;
  }

  const gatewayBase = await resolveWebTorrentGatewayUrl();
  const publicGatewayDisplay =
    gatewayBase && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(gatewayBase)
      ? gatewayBase
      : (process.env.FAMILYFLIX_PUBLIC_URL?.trim() || "https://familyflix.demuregram.org");

  if (gatewayBase && source.infoHash) {
    // Build candidate list: primary source first, then alternative approved torrents (720p/1080p x264) for same movie
    let candidateSources = [source];
    if (source.movieSourceId) {
      try {
        const siblings = await db
          .select()
          .from(importedTorrentSources)
          .where(
            and(
              eq(importedTorrentSources.movieSourceId, source.movieSourceId),
              eq(importedTorrentSources.playbackStatus, "active"),
              eq(importedTorrentSources.rightsStatus, "approved"),
            ),
          );
        const others = siblings
          .filter((s) => s.id !== source.id && s.infoHash && s.infoHash !== source.infoHash)
          .sort((a, b) => {
            const aScore = (a.videoCodec !== "x265" ? 500 : 0) + (a.quality === "720p" ? 200 : a.quality === "1080p" ? 100 : 0) + (a.seeders ?? 0) * 5;
            const bScore = (b.videoCodec !== "x265" ? 500 : 0) + (b.quality === "720p" ? 200 : b.quality === "1080p" ? 100 : 0) + (b.seeders ?? 0) * 5;
            return bScore - aScore;
          });
        candidateSources = [source, ...others.slice(0, 2)];
      } catch {}
    }

    let lastUpstreamStatus = 503;
    let lastUpstreamError = "Stream peers are taking longer than expected to respond. Retrying automatically.";
    let gatewayReachable = false;

    for (const candidate of candidateSources) {
      if (!candidate.infoHash) continue;
      if (request.destroyed || response.destroyed || response.writableEnded) return;

      const connectController = new AbortController();
      const connectTimer = setTimeout(() => {
        connectController.abort(new Error("Gateway upstream response headers timed out."));
      }, 42_000);

      const onClientAbort = () => {
        clearTimeout(connectTimer);
        connectController.abort();
      };
      request.once("aborted", onClientAbort);
      response.once("close", onClientAbort);

      try {
        const upstreamUrl = new URL(`${gatewayBase}/stream`);
        upstreamUrl.searchParams.set("hash", candidate.infoHash);
        upstreamUrl.searchParams.set("slug", row.movie.slug);
        if (candidate.sourceUrl) upstreamUrl.searchParams.set("src", candidate.sourceUrl);
        const upstreamHeaders: Record<string, string> = {};
        const rangeHeader = request.header("range");
        if (rangeHeader) upstreamHeaders.range = rangeHeader;
        const gwToken = process.env.WEBTORRENT_GATEWAY_TOKEN?.trim();
        if (gwToken) upstreamHeaders["x-gateway-token"] = gwToken;

        const upstream = await fetch(upstreamUrl.toString(), {
          method: headOnly || request.method === "HEAD" ? "HEAD" : "GET",
          headers: upstreamHeaders,
          signal: connectController.signal,
        });
        clearTimeout(connectTimer);
        gatewayReachable = true;

        if (upstream.ok || upstream.status === 206) {
          response.status(upstream.status);
          for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "content-disposition"]) {
            const val = upstream.headers.get(h);
            if (val) response.setHeader(h, val);
          }
          response.setHeader("Cache-Control", "private, no-store");
          if (headOnly || request.method === "HEAD" || !upstream.body) {
            request.removeListener("aborted", onClientAbort);
            response.removeListener("close", onClientAbort);
            response.end();
            return;
          }

          const { Readable } = await import("node:stream");
          const proxyStream = Readable.fromWeb(upstream.body as any);
          const cleanupProxy = () => {
            request.removeListener("aborted", onClientAbort);
            response.removeListener("close", onClientAbort);
            if (!proxyStream.destroyed) {
              try { proxyStream.destroy(); } catch {}
            }
          };
          proxyStream.on("error", (streamErr) => {
            request.log?.warn({ err: streamErr, slug }, "Upstream gateway stream interrupted");
            cleanupProxy();
            if (!response.headersSent) {
              response.status(503).json({
                error: "Stream interrupted while buffering from peers. Retrying.",
                gatewayUrl: publicGatewayDisplay,
              });
            } else if (!response.destroyed) {
              try { response.destroy(); } catch {}
            }
          });
          proxyStream.once("end", () => {
            request.removeListener("aborted", onClientAbort);
            response.removeListener("close", onClientAbort);
          });
          request.once("aborted", cleanupProxy);
          response.once("close", () => {
            if (!response.writableEnded) cleanupProxy();
          });
          proxyStream.pipe(response);
          return;
        }

        request.removeListener("aborted", onClientAbort);
        response.removeListener("close", onClientAbort);

        if (upstream.status === 503 || upstream.status === 404) {
          lastUpstreamStatus = upstream.status;
          const ct = upstream.headers.get("content-type") || "";
          if (ct.includes("application/json")) {
            const body = await upstream.json().catch(() => null) as { error?: string } | null;
            if (body?.error) lastUpstreamError = body.error;
          }
          continue;
        }
      } catch (err) {
        clearTimeout(connectTimer);
        request.removeListener("aborted", onClientAbort);
        response.removeListener("close", onClientAbort);
        if (request.destroyed || response.destroyed || response.writableEnded) return;
        request.log?.warn({ err, slug, gatewayBase, hash: candidate.infoHash }, "Gateway fetch attempt failed");
      }
    }

    if (gatewayReachable && !response.headersSent) {
      response.status(lastUpstreamStatus).json({
        error: lastUpstreamError,
        gatewayUrl: publicGatewayDisplay,
      });
      return;
    }
  }

  let media;
  try {
    media = await openApprovedTorrentMedia(source);
  } catch (error) {
    request.log?.warn({ titleId: row.movie.id, torrentId: source.id, err: error }, "Approved torrent media is connecting or momentarily unavailable");
    response.status(503).json({ error: "This stream is currently initializing. Please retry in a moment." });
    return;
  }

  const [currentSource] = await db.select().from(importedTorrentSources)
    .where(eq(importedTorrentSources.id, source.id))
    .limit(1);
  if (!currentSource || !isTorrentPlaybackEligible(currentSource, true)) {
    await stopTorrentSourceStreams(source.id);
    response.status(403).json({ error: "This torrent source is no longer active and approved." });
    return;
  }

  const range = parseSingleByteRange(request.header("range"), media.length);
  if (!range) {
    response.setHeader("Content-Range", `bytes */${media.length}`);
    response.status(416).end();
    return;
  }
  const contentLength = range.end - range.start + 1;
  if (headOnly || request.method === "HEAD") {
    response.status(range.partial ? 206 : 200);
    response.setHeader("Accept-Ranges", "bytes");
    response.setHeader("Content-Type", media.contentType);
    response.setHeader("Content-Length", String(contentLength));
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Disposition", `inline; filename="familyflix-${row.movie.slug}.mp4"`);
    if (range.partial) {
      response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${media.length}`);
    }
    response.end();
    return;
  }

  let stream: NodeJS.ReadableStream;
  try {
    stream = media.createReadStream({ start: range.start, end: range.end });
  } catch {
    response.status(403).json({ error: "This torrent source is no longer active." });
    return;
  }

  // Wait up to 5.5s for the first media chunk before committing headers so
  // blocked P2P environments fail fast cleanly instead of hanging <video>.
  const firstChunk = await new Promise<Buffer | null>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      (stream as any).destroy?.();
      reject(new Error("No peer data received within 5500ms."));
    }, 5500);

    const onData = (chunk: Buffer) => {
      if (settled) return;
      settled = true;
      (stream as any).pause?.();
      cleanup();
      resolve(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      (stream as any).destroy?.();
      reject(new Error("Client aborted stream request."));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      request.removeListener("aborted", onAborted);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    request.once("aborted", onAborted);
  }).catch((error: Error) => {
    request.log?.warn({ titleId: row.movie.id, torrentId: source.id, err: error }, "Torrent peer data stalled before first byte");
    if (!response.headersSent) {
      response.status(503).json({
        error: "Unable to connect to BitTorrent peers from this server (outbound P2P ports may be restricted by hosting firewall). Configure WEBTORRENT_GATEWAY_URL or attach a direct HTTPS MP4/HLS source.",
      });
    }
    return undefined;
  });

  if (firstChunk === undefined || response.headersSent) return;

  response.status(range.partial ? 206 : 200);
  response.setHeader("Accept-Ranges", "bytes");
  response.setHeader("Content-Type", media.contentType);
  response.setHeader("Content-Length", String(contentLength));
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Content-Disposition", `inline; filename="familyflix-${row.movie.slug}.mp4"`);
  if (range.partial) {
    response.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${media.length}`);
  }

  if (firstChunk && firstChunk.length > 0) {
    response.write(firstChunk);
  }
  if (firstChunk === null) {
    response.end();
    return;
  }

  stream.once("error", (error) => {
    request.log?.warn({ titleId: row.movie.id, torrentId: source.id, err: error }, "Torrent stream ended with an error");
    if (!response.headersSent) response.status(503);
    response.destroy(error);
  });
  request.once("aborted", () => (stream as any).destroy?.());
  response.once("close", () => {
    if (!response.writableEnded) (stream as any).destroy?.();
  });
  (stream as any).resume?.();
  stream.pipe(response);
}

const imageProxyCache = new Map<string, { buf: Buffer; contentType: string }>();

router.get("/v1/image-proxy", async (req, res) => {
  const imageUrl = req.query.url as string | undefined;
  if (!imageUrl) {
    res.status(400).send("Image URL required");
    return;
  }
  const target = imageUrl.replace("https://yts.pw/", "https://img.yts.pw/");
  const cachedImg = imageProxyCache.get(target);
  if (cachedImg) {
    res.setHeader("Content-Type", cachedImg.contentType);
    res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000, immutable");
    res.send(cachedImg.buf);
    return;
  }
  try {
    const upstream = await fetch(target, {
      signal: AbortSignal.timeout(4000),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Referer": "https://img.yts.pw/",
      },
    });
    if (!upstream.ok) {
      res.status(upstream.status).send("Failed to fetch image");
      return;
    }
    const contentType = upstream.headers.get("content-type") || "image/jpeg";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=604800, s-maxage=2592000, immutable");
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (imageProxyCache.size > 400) {
      const oldestKey = imageProxyCache.keys().next().value;
      if (oldestKey) imageProxyCache.delete(oldestKey);
    }
    imageProxyCache.set(target, { buf: buffer, contentType });
    res.send(buffer);
  } catch {
    res.status(502).send("Proxy error");
  }
});

router.get("/v1/titles", async (request, response) => {
  const parsed = ListPublicTitlesQueryParams.safeParse(request.query);
  if (!parsed.success) {
    response.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid catalog filters." });
    return;
  }
  const offset = request.query.offset ? Number(request.query.offset) : 0;
  const genre = request.query.genre as string | undefined;

  await catalogService.ensureLoaded();
  const { titles, total } = catalogService.getPublicTitles({
    query: parsed.data.query,
    kind: parsed.data.kind,
    genre,
    offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
    limit: parsed.data.limit,
  });

  response.setHeader("X-Catalog-Total", String(total));
  response.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  response.json(titles);
});

async function warmTorrentSource(
  torrent: NonNullable<Awaited<ReturnType<typeof getPublicCatalogRowBySlug>>>["torrent"],
  slug: string,
): Promise<void> {
  if (!torrent) return;
  const gatewayBase = await resolveWebTorrentGatewayUrl();
  if (gatewayBase && torrent.infoHash) {
    try {
      const url = new URL(`${gatewayBase}/stream`);
      url.searchParams.set("hash", torrent.infoHash);
      url.searchParams.set("slug", slug);
      if (torrent.sourceUrl) url.searchParams.set("src", torrent.sourceUrl);
      const headers: Record<string, string> = {};
      const gwToken = process.env.WEBTORRENT_GATEWAY_TOKEN?.trim();
      if (gwToken) headers["x-gateway-token"] = gwToken;
      await fetch(url.toString(), {
        method: "HEAD",
        headers,
        signal: AbortSignal.timeout(5000),
      });
    } catch {}
    return;
  }
  await openApprovedTorrentMedia(torrent).catch(() => {});
}

function isLikelyBotUserAgent(request: import("express").Request): boolean {
  const ua = (request.header("user-agent") || "").toLowerCase();
  return /bot|crawl|spider|slurp|facebookexternalhit|meta-webindexer|headless|preview|WhatsApp|Discordbot|Twitterbot/i.test(ua);
}

router.get("/v1/titles/:slug", async (request, response) => {
  const parsed = GetPublicTitleParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid title slug." });
    return;
  }
  const row = await getPublicCatalogRowBySlug(parsed.data.slug);
  if (!row) {
    response.status(404).json({ error: "This title is not available in the approved catalog." });
    return;
  }
  response.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  response.json(toPublicTitleDetail(row));
});

router.get("/playback/history", requireSession, async (_request, response): Promise<void> => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const sessionUser = response.locals.session.user;
  const userId = sessionUser.id;
  if (!(await isUserPremiumSubscriberAsync(userId, sessionUser.email, sessionUser.role))) {
    response.json({ items: [], cloudSyncEnabled: false, tier: "free" });
    return;
  }
  const rows = await db
    .select({
      progressSeconds: playbackProgress.progressSeconds,
      durationSeconds: playbackProgress.durationSeconds,
      updatedAt: playbackProgress.updatedAt,
      episodeId: playbackProgress.episodeId,
      slug: movies.slug,
      name: movies.name,
      posterUrl: movies.posterUrl,
      backdropUrl: movies.backdropUrl,
      rating: movies.rating,
      episodeName: seriesEpisodes.name,
      episodeNumber: seriesEpisodes.episodeNumber,
    })
    .from(playbackProgress)
    .innerJoin(movies, and(eq(playbackProgress.movieId, movies.id), eq(movies.status, "published")))
    .leftJoin(seriesEpisodes, eq(playbackProgress.episodeId, seriesEpisodes.id))
    .where(eq(playbackProgress.userId, userId))
    .orderBy(desc(playbackProgress.updatedAt))
    .limit(40);

  const items = rows
    .filter((r) => r.durationSeconds > 0 && r.progressSeconds > 10 && r.progressSeconds / r.durationSeconds < 0.95)
    .slice(0, 20)
    .map((r) => ({
      slug: r.slug,
      name: r.name,
      posterUrl: r.posterUrl ? r.posterUrl.replace("https://yts.pw/", "https://img.yts.pw/") : undefined,
      backdropUrl: r.backdropUrl ? r.backdropUrl.replace("https://yts.pw/", "https://img.yts.pw/") : undefined,
      progressSeconds: r.progressSeconds,
      durationSeconds: r.durationSeconds,
      episodeId: r.episodeId || undefined,
      episodeName: r.episodeName ? (r.episodeNumber ? `E${r.episodeNumber}: ${r.episodeName}` : r.episodeName) : undefined,
      rating: r.rating || undefined,
      lastUpdated: r.updatedAt ? new Date(r.updatedAt).getTime() : Date.now(),
    }));

  response.json({ items });
});

router.delete("/playback/history", requireSession, async (_request, response): Promise<void> => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const userId = response.locals.session.user.id;
  await db.delete(playbackProgress).where(eq(playbackProgress.userId, userId));
  response.json({ success: true });
});

router.get("/playback/:slug", async (request, response) => {
  const parsed = GetPlaybackParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid title slug." });
    return;
  }
  const row = await getPublicCatalogRowBySlug(parsed.data.slug);
  if (!row) {
    response.status(404).json({ error: "This title is not available in the approved catalog." });
    return;
  }
  const playback = await getPlaybackForRow(row);
  if (!playback) {
    response.status(403).json({ error: "Rights or playback requirements are not currently satisfied." });
    return;
  }
  const torrentStreamPath = `/api/playback/${encodeURIComponent(parsed.data.slug)}/media`;
  if (row.torrent && playback.url === torrentStreamPath) {
    if (!isLikelyBotUserAgent(request)) {
      warmTorrentSource(row.torrent, row.movie.slug).catch(() => {});
    }
    response.json(playback);
    return;
  }
  const urlIssue = validatePublicHttpUrl(playback.url);
  if (urlIssue || /magnet|torrent/i.test(playback.url)) {
    request.log?.error({ titleId: row.movie.id }, "Playback source failed the media URL policy");
    response.status(403).json({ error: "This media source is not accepted for playback." });
    return;
  }
  response.json(playback);
});

router.get("/playback/:slug/media", async (request, response): Promise<void> => {
  const parsed = GetPlaybackParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid title slug." });
    return;
  }
  await serveTorrentMedia(request, response, parsed.data.slug);
});

router.head("/playback/:slug/media", async (request, response): Promise<void> => {
  const parsed = GetPlaybackParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).end();
    return;
  }
  await serveTorrentMedia(request, response, parsed.data.slug, true);
});

router.get("/playback/:slug/episodes/:episodeId/media", async (request, response): Promise<void> => {
  const parsed = GetEpisodePlaybackParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid series or episode ID." });
    return;
  }
  await serveTorrentMedia(request, response, parsed.data.slug, false, parsed.data.episodeId);
});

router.head("/playback/:slug/episodes/:episodeId/media", async (request, response): Promise<void> => {
  const parsed = GetEpisodePlaybackParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).end();
    return;
  }
  await serveTorrentMedia(request, response, parsed.data.slug, true, parsed.data.episodeId);
});

router.get("/playback/:slug/episodes/:episodeId", async (request, response) => {
  const parsed = GetEpisodePlaybackParams.safeParse(request.params);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid series or episode ID." });
    return;
  }
  const row = await getPublicCatalogRowBySlug(parsed.data.slug);
  const episodeIsVisible = row?.movie.kind === "series" &&
    row.episodes.some(({ episode }) => episode.id === parsed.data.episodeId);
  if (!row || !episodeIsVisible) {
    response.status(404).json({ error: "This episode is not available in the approved catalog." });
    return;
  }
  const playback = await getEpisodePlaybackForRow(row, parsed.data.episodeId);
  if (!playback) {
    response.status(403).json({ error: "Episode rights or playback requirements are not currently satisfied." });
    return;
  }
  const torrentStreamPath = `/api/playback/${encodeURIComponent(parsed.data.slug)}/episodes/${encodeURIComponent(parsed.data.episodeId)}/media`;
  if (playback.url === torrentStreamPath) {
    if (row.torrent && !isLikelyBotUserAgent(request)) {
      warmTorrentSource(row.torrent, row.movie.slug).catch(() => {});
    }
    response.json(playback);
    return;
  }
  const urlIssue = validatePublicHttpUrl(playback.url);
  if (urlIssue || /magnet|torrent/i.test(playback.url)) {
    request.log?.error({ episodeId: parsed.data.episodeId }, "Episode playback source failed the media URL policy");
    response.status(403).json({ error: "This media source is not accepted for playback." });
    return;
  }
  response.json(playback);
});

async function getPlayableProgressTarget(slug: string, episodeId?: string | null) {
  const row = await getPublicCatalogRowBySlug(slug);
  if (!row) return null;
  if (episodeId) {
    const playback = await getEpisodePlaybackForRow(row, episodeId);
    return playback ? { row, episodeId } : null;
  }
  return await getPlaybackForRow(row) ? { row, episodeId: null } : null;
}

function progressResponse(record?: typeof playbackProgress.$inferSelect) {
  return {
    progressSeconds: record?.progressSeconds ?? 0,
    durationSeconds: record?.durationSeconds ?? 0,
    updatedAt: record?.updatedAt?.toISOString() ?? null,
  };
}

async function readPlaybackProgress(
  slug: string,
  episodeId: string | null,
  userId: string,
  response: import("express").Response,
): Promise<void> {
  const target = await getPlayableProgressTarget(slug, episodeId);
  if (!target) {
    response.status(404).json({ error: "This title or episode is not currently playable." });
    return;
  }
  const filters = [
    eq(playbackProgress.userId, userId),
    eq(playbackProgress.movieId, target.row.movie.id),
    target.episodeId
      ? eq(playbackProgress.episodeId, target.episodeId)
      : isNull(playbackProgress.episodeId),
  ];
  const [record] = await db.select().from(playbackProgress).where(and(...filters)).limit(1);
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  response.json(progressResponse(record));
}

async function savePlaybackProgress(
  slug: string,
  episodeId: string | null,
  userId: string,
  progressSeconds: number,
  durationSeconds: number,
  response: import("express").Response,
): Promise<void> {
  if (
    progressSeconds > durationSeconds ||
    durationSeconds <= 0 ||
    progressSeconds > 86400 ||
    durationSeconds > 86400
  ) {
    response.status(400).json({ error: "Playback progress must be within the video duration." });
    return;
  }
  const target = await getPlayableProgressTarget(slug, episodeId);
  if (!target) {
    response.status(404).json({ error: "This title or episode is not currently playable." });
    return;
  }
  const values = {
    userId,
    movieId: target.row.movie.id,
    episodeId: target.episodeId,
    progressSeconds,
    durationSeconds,
    updatedAt: new Date(),
  };
  try {
    const filters = [
      eq(playbackProgress.userId, userId),
      eq(playbackProgress.movieId, target.row.movie.id),
      target.episodeId
        ? eq(playbackProgress.episodeId, target.episodeId)
        : isNull(playbackProgress.episodeId),
    ];
    const [existing] = await db
      .select({ userId: playbackProgress.userId })
      .from(playbackProgress)
      .where(and(...filters))
      .limit(1);
    if (existing) {
      await db
        .update(playbackProgress)
        .set({ progressSeconds, durationSeconds, updatedAt: values.updatedAt })
        .where(and(...filters));
    } else {
      await db.insert(playbackProgress).values(values);
    }
  } catch (err) {
    logger.warn({ err, slug, episodeId }, "Non-fatal playback progress persistence warning");
  }
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  response.json(progressResponse(values));
}

router.delete("/playback/:slug/progress", requireSession, async (request, response): Promise<void> => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const params = GetPlaybackProgressParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: "Invalid playback progress request." });
    return;
  }
  const [movie] = await db.select({ id: movies.id }).from(movies).where(eq(movies.slug, params.data.slug)).limit(1);
  if (movie) {
    await db
      .delete(playbackProgress)
      .where(
        and(
          eq(playbackProgress.userId, response.locals.session.user.id),
          eq(playbackProgress.movieId, movie.id),
          isNull(playbackProgress.episodeId),
        ),
      );
  }
  response.json({ success: true });
});

router.delete("/playback/:slug/episodes/:episodeId/progress", requireSession, async (request, response): Promise<void> => {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Vary", "Cookie");
  const params = GetEpisodePlaybackProgressParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: "Invalid episode progress request." });
    return;
  }
  const [movie] = await db.select({ id: movies.id }).from(movies).where(eq(movies.slug, params.data.slug)).limit(1);
  if (movie) {
    await db
      .delete(playbackProgress)
      .where(
        and(
          eq(playbackProgress.userId, response.locals.session.user.id),
          eq(playbackProgress.movieId, movie.id),
          eq(playbackProgress.episodeId, params.data.episodeId),
        ),
      );
  }
  response.json({ success: true });
});

router.get("/playback/:slug/progress", requireSession, async (request, response): Promise<void> => {
  const params = GetPlaybackProgressParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: "Invalid playback progress request." });
    return;
  }
  await readPlaybackProgress(
    params.data.slug,
    null,
    response.locals.session.user.id,
    response,
  );
});

router.get("/playback/:slug/episodes/:episodeId/progress", requireSession, async (request, response): Promise<void> => {
  const params = GetEpisodePlaybackProgressParams.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ error: "Invalid episode progress request." });
    return;
  }
  await readPlaybackProgress(
    params.data.slug,
    params.data.episodeId,
    response.locals.session.user.id,
    response,
  );
});

router.put("/playback/:slug/progress", requireSession, async (request, response): Promise<void> => {
  const params = SavePlaybackProgressParams.safeParse(request.params);
  const parsed = SavePlaybackProgressBody.safeParse(request.body);
  if (!params.success || !parsed.success) {
    response.status(400).json({ error: "Invalid playback progress." });
    return;
  }
  const sessionUser = response.locals.session.user;
  if (!(await isUserPremiumSubscriberAsync(sessionUser.id, sessionUser.email, sessionUser.role))) {
    response.json({
      success: false,
      cloudSyncEnabled: false,
      tier: "free",
      message: "Cross-device cloud watch sync requires a FamilyFlix VIP subscription.",
    });
    return;
  }
  await savePlaybackProgress(
    params.data.slug,
    null,
    sessionUser.id,
    parsed.data.progressSeconds,
    parsed.data.durationSeconds,
    response,
  );
});

router.put("/playback/:slug/episodes/:episodeId/progress", requireSession, async (request, response): Promise<void> => {
  const params = SaveEpisodePlaybackProgressParams.safeParse(request.params);
  const parsed = SaveEpisodePlaybackProgressBody.safeParse(request.body);
  if (!params.success || !parsed.success) {
    response.status(400).json({ error: "Invalid episode progress." });
    return;
  }
  const sessionUser = response.locals.session.user;
  if (!(await isUserPremiumSubscriberAsync(sessionUser.id, sessionUser.email, sessionUser.role))) {
    response.json({
      success: false,
      cloudSyncEnabled: false,
      tier: "free",
      message: "Cross-device cloud watch sync requires a FamilyFlix VIP subscription.",
    });
    return;
  }
  await savePlaybackProgress(
    params.data.slug,
    params.data.episodeId,
    sessionUser.id,
    parsed.data.progressSeconds,
    parsed.data.durationSeconds,
    response,
  );
});

router.get("/site-config", async (_request, response) => {
  const [record] = await db.select().from(siteSettings).where(eq(siteSettings.id, "default")).limit(1);
  const value = record?.value as Record<string, unknown> | undefined;
  const name = typeof value?.name === "string" ? value.name : "FamilyFlix";
  const tagline = typeof value?.tagline === "string"
    ? value.tagline
    : "Rights-reviewed films and series within DemureGram.";
  const contactName = process.env.COPYRIGHT_CONTACT_NAME?.trim();
  const contactEmail = process.env.COPYRIGHT_CONTACT_EMAIL?.trim();
  const contactAddress = process.env.COPYRIGHT_CONTACT_ADDRESS?.trim();
  const copyrightContact = contactName && contactEmail && contactAddress
    ? { name: contactName, email: contactEmail, address: contactAddress }
    : null;
  const resolvedGatewayUrl = await resolveWebTorrentGatewayUrl();
  const webtorrentGatewayUrl =
    resolvedGatewayUrl && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(resolvedGatewayUrl)
      ? resolvedGatewayUrl
      : (process.env.FAMILYFLIX_PUBLIC_URL?.trim() || "https://familyflix.demuregram.org");
  response.json({ name, tagline, copyrightContactReady: Boolean(copyrightContact), copyrightContact, webtorrentGatewayUrl });
});

router.get("/ai/tts", async (request, response) => {
  const text = typeof request.query.text === "string" ? request.query.text.trim() : "";
  const voice = typeof request.query.voice === "string" ? request.query.voice.trim() : "emma";

  if (!text) {
    response.status(400).json({ error: "Missing required 'text' parameter." });
    return;
  }

  // Cap maximum speech request length to 2000 characters
  if (text.length > 2000) {
    response.status(400).json({ error: "Text exceeds maximum allowed length of 2000 characters." });
    return;
  }

  try {
    const audio = await generateHumanSpeech(text, voice);
    response.setHeader("Content-Type", "audio/mpeg");
    response.setHeader("Content-Length", audio.length);
    response.setHeader("Cache-Control", "public, max-age=86400, immutable");
    response.setHeader("Accept-Ranges", "bytes");
    response.send(audio);
  } catch (error: unknown) {
    logger.error({ err: error }, "Failed to generate human speech audio");
    response.status(500).json({ error: "Speech generation failed. Please try again." });
  }
});

export default router;
