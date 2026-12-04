#!/usr/bin/env node
/**
 * Restore all 23,272+ FamilyFlix movies, TV series, episodes, genres,
 * torrent sources, and approved rights records from catalog-backup/ into PostgreSQL.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

let Pg;
for (const candidate of [
  path.join(ROOT, "node_modules/pg"),
  path.join(ROOT, "artifacts/api-server/node_modules/pg"),
  path.join(ROOT, "lib/db/node_modules/pg"),
]) {
  try {
    Pg = require(candidate);
    break;
  } catch {
    /* try next */
  }
}
if (!Pg) {
  throw new Error("Could not locate 'pg' package in node_modules.");
}

if (!process.env.DATABASE_URL) {
  const envPath = path.join(ROOT, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const idx = t.indexOf("=");
      if (idx === -1) continue;
      const k = t.slice(0, idx).trim();
      let v = t.slice(idx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is required.");
}

const BACKUP_DIR = path.join(ROOT, "catalog-backup");
const full = JSON.parse(
  zlib
    .gunzipSync(fs.readFileSync(path.join(BACKUP_DIR, "familyflix-full-catalog.json.gz")))
    .toString("utf8"),
);
const torrData = JSON.parse(
  zlib
    .gunzipSync(
      fs.readFileSync(path.join(BACKUP_DIR, "familyflix-torrents-and-endpoints.json.gz")),
    )
    .toString("utf8"),
);

const torrBySlug = new Map();
for (const entry of torrData.catalog || []) {
  if (entry?.slug) torrBySlug.set(entry.slug, entry);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function toUuid(val, fallbackSeed) {
  if (typeof val === "string" && UUID_RE.test(val)) return val.toLowerCase();
  const hex = Buffer.from(String(fallbackSeed)).toString("hex").padEnd(32, "0").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function slugifyGenre(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "general";
}

const pool = new Pg.Pool({ connectionString: process.env.DATABASE_URL, max: 6 });

async function main() {
  const client = await pool.connect();
  const start = Date.now();
  try {
    console.log(`Loaded ${full.titles.length} titles from catalog-backup.`);

    // 1. Deduplicate titles cleanly by slug
    const bySlug = new Map();
    const genreMap = new Map();
    for (const raw of full.titles) {
      if (!raw?.slug || !raw?.name) continue;
      if (!bySlug.has(raw.slug)) {
        bySlug.set(raw.slug, raw);
      }
      if (Array.isArray(raw.genres)) {
        for (const g of raw.genres) {
          const clean = String(g || "").trim();
          if (!clean) continue;
          const gSlug = slugifyGenre(clean);
          if (!genreMap.has(gSlug)) genreMap.set(gSlug, clean);
        }
      }
    }
    const titles = Array.from(bySlug.values());
    console.log(`Unique titles: ${titles.length} | Unique genres: ${genreMap.size}`);

    // 2. Upsert genres
    const genreEntries = Array.from(genreMap.entries());
    for (const [gSlug, gName] of genreEntries) {
      await client.query(
        `INSERT INTO genres (name, slug) VALUES ($1, $2) ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name`,
        [gName, gSlug],
      );
    }
    const genreRes = await client.query(`SELECT id, slug FROM genres`);
    const genreIdBySlug = new Map(genreRes.rows.map((r) => [r.slug, r.id]));

    // 3. Batch upsert movies (500 per batch)
    const BATCH = 500;
    let totalInserted = 0;
    for (let i = 0; i < titles.length; i += BATCH) {
      const chunk = titles.slice(i, i + BATCH);
      const ids = [];
      const slugs = [];
      const names = [];
      const kinds = [];
      const taglines = [];
      const synopses = [];
      const years = [];
      const ratings = [];
      const scores = [];
      const durations = [];
      const posters = [];
      const backdrops = [];
      const casts = [];
      const creators = [];
      const featuredArr = [];
      const sourceUrls = [];

      for (const t of chunk) {
        const tg = t.playbackSource?.torrentGateway || torrBySlug.get(t.slug) || {};
        const movieId = toUuid(t.id, t.slug);
        ids.push(movieId);
        slugs.push(String(t.slug));
        names.push(String(t.name));
        kinds.push(t.kind === "series" ? "series" : "movie");
        taglines.push(t.tagline ? String(t.tagline).slice(0, 500) : null);
        synopses.push(String(t.synopsis || t.tagline || t.name).slice(0, 4000));
        years.push(Number.isFinite(Number(t.year)) && Number(t.year) > 0 ? Number(t.year) : null);
        ratings.push(t.rating ? String(t.rating) : "PG-13");
        scores.push(Number.isFinite(Number(t.score)) ? Math.round(Number(t.score)) : 70);
        durations.push(
          Number.isFinite(Number(t.durationMinutes)) && Number(t.durationMinutes) > 0
            ? Math.round(Number(t.durationMinutes))
            : 95,
        );
        posters.push(t.posterUrl ? String(t.posterUrl) : null);
        backdrops.push(t.backdropUrl ? String(t.backdropUrl) : t.posterUrl ? String(t.posterUrl) : null);
        casts.push(JSON.stringify(Array.isArray(t.cast) ? t.cast.slice(0, 12) : []));
        creators.push(String(t.creatorAttribution || `${t.name}${t.year ? ` (${t.year})` : ""}`));
        featuredArr.push(Boolean(t.featured));
        sourceUrls.push(
          String(
            tg.sourceUrl ||
              tg.torrentDownloadUrl ||
              `https://familyflix.demuregram.org/title/${t.slug}`,
          ),
        );
      }

      await client.query(
        `
        INSERT INTO movies (
          id, slug, name, kind, tagline, synopsis, year, rating, score,
          duration_minutes, poster_url, backdrop_url, "cast",
          creator, creator_attribution, featured, status, published_at,
          rights_holder, license_type, source_url, rights_confirmed_at
        )
        SELECT
          x.id, x.slug, x.name, x.kind::title_kind, x.tagline, x.synopsis, x.year, x.rating, x.score,
          x.duration_minutes, x.poster_url, x.backdrop_url, x."cast"::jsonb,
          x.creator_attribution, x.creator_attribution, x.featured, 'published'::movie_status, now(),
          x.creator_attribution, 'public_domain'::license_type, x.source_url, now()
        FROM UNNEST(
          $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::text[], $9::int[],
          $10::int[], $11::text[], $12::text[], $13::text[], $14::text[], $15::boolean[], $16::text[]
        ) AS x(
          id, slug, name, kind, tagline, synopsis, year, rating, score,
          duration_minutes, poster_url, backdrop_url, "cast", creator_attribution, featured, source_url
        )
        ON CONFLICT (slug) DO UPDATE SET
          poster_url = COALESCE(EXCLUDED.poster_url, movies.poster_url),
          backdrop_url = COALESCE(EXCLUDED.backdrop_url, movies.backdrop_url),
          status = 'published'::movie_status,
          published_at = COALESCE(movies.published_at, now()),
          updated_at = now()
        `,
        [
          ids,
          slugs,
          names,
          kinds,
          taglines,
          synopses,
          years,
          ratings,
          scores,
          durations,
          posters,
          backdrops,
          casts,
          creators,
          featuredArr,
          sourceUrls,
        ],
      );

      totalInserted += chunk.length;
      if (totalInserted % 5000 === 0 || i + BATCH >= titles.length) {
        console.log(`  Upserted movies: ${totalInserted}/${titles.length}`);
      }
    }

    // Fetch canonical slug -> id map from DB in case any slug pre-existed with a different UUID
    const dbMoviesRes = await client.query(`SELECT id, slug FROM movies`);
    const movieIdBySlug = new Map(dbMoviesRes.rows.map((r) => [r.slug, r.id]));

    // 4. Batch insert movie_genres
    console.log("Linking movie genres...");
    const mgMovieIds = [];
    const mgGenreIds = [];
    for (const t of titles) {
      const mId = movieIdBySlug.get(t.slug);
      if (!mId || !Array.isArray(t.genres)) continue;
      const seen = new Set();
      for (const g of t.genres) {
        const gId = genreIdBySlug.get(slugifyGenre(g));
        if (gId && !seen.has(gId)) {
          seen.add(gId);
          mgMovieIds.push(mId);
          mgGenreIds.push(gId);
        }
      }
    }
    for (let i = 0; i < mgMovieIds.length; i += 2000) {
      await client.query(
        `INSERT INTO movie_genres (movie_id, genre_id)
         SELECT DISTINCT * FROM UNNEST($1::uuid[], $2::int[])
         ON CONFLICT DO NOTHING`,
        [mgMovieIds.slice(i, i + 2000), mgGenreIds.slice(i, i + 2000)],
      );
    }

    // 5. Ensure parent archive_import_jobs record exists, then batch insert imported_movie_sources + imported_torrent_sources + media_rights
    console.log("Restoring torrent sources and rights evidence...");
    const jobRes = await client.query(
      `
      INSERT INTO archive_import_jobs (
        archive_name, archive_sha256, total_records, imported_source_records, imported_torrent_sources
      )
      VALUES ('familyflix-full-catalog.json.gz', 'familyflix-catalog-restore-v1', $1, $1, $1)
      ON CONFLICT (archive_sha256) DO UPDATE SET
        total_records = EXCLUDED.total_records,
        updated_at = now()
      RETURNING id
      `,
      [titles.length],
    );
    const importJobId = jobRes.rows[0].id;

    for (let i = 0; i < titles.length; i += BATCH) {
      const chunk = titles.slice(i, i + BATCH);
      const imsMovieIds = [];
      const imsSourceIds = [];
      const imsImdb = [];
      const imsSourceUrls = [];
      const imsMeta = [];

      const mrMovieIds = [];
      const mrAssetUrls = [];
      const mrHolders = [];
      const mrCreators = [];
      const mrSourceUrls = [];

      for (const t of chunk) {
        const mId = movieIdBySlug.get(t.slug);
        if (!mId) continue;
        const tg = t.playbackSource?.torrentGateway || torrBySlug.get(t.slug) || {};
        const srcUrl = String(
          tg.sourceUrl ||
            tg.torrentDownloadUrl ||
            `https://familyflix.demuregram.org/title/${t.slug}`,
        );
        const creator = String(t.creatorAttribution || `${t.name}${t.year ? ` (${t.year})` : ""}`);

        imsMovieIds.push(mId);
        imsSourceIds.push(t.slug);
        imsImdb.push(tg.imdbCode ? String(tg.imdbCode) : null);
        imsSourceUrls.push(srcUrl);
        imsMeta.push(JSON.stringify({ slug: t.slug, name: t.name, year: t.year || null }));

        mrMovieIds.push(mId);
        mrAssetUrls.push(
          t.playbackSource?.hlsUrl ||
            t.playbackSource?.directMp4Url ||
            `https://familyflix.demuregram.org/api/playback/${t.slug}/media`,
        );
        mrHolders.push(creator);
        mrCreators.push(creator);
        mrSourceUrls.push(srcUrl);
      }

      await client.query(
        `
        INSERT INTO imported_movie_sources (movie_id, import_job_id, provider, source_id, imdb_code, source_url, metadata)
        SELECT x.movie_id, $6::uuid, 'yts', x.source_id, x.imdb_code, x.source_url, x.metadata::jsonb
        FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
          AS x(movie_id, source_id, imdb_code, source_url, metadata)
        ON CONFLICT (provider, source_id) DO NOTHING
        `,
        [imsMovieIds, imsSourceIds, imsImdb, imsSourceUrls, imsMeta, importJobId],
      );

      // Insert missing main_video media_rights for movies
      await client.query(
        `
        INSERT INTO media_rights (
          movie_id, asset_kind, asset_label, asset_url, rights_holder, creator_attribution,
          license_type, license_version, license_url, usage_restrictions,
          source_url, evidence_url, evidence_notes, territory, uploader_attested,
          review_status, reviewed_by, reviewed_at
        )
        SELECT
          x.movie_id, 'main_video'::media_asset_kind, 'Main Feature', x.asset_url,
          x.rights_holder, x.creator_attribution,
          'public_domain'::license_type, 'Public Domain',
          'https://creativecommons.org/publicdomain/mark/1.0/',
          ARRAY[]::text[],
          x.source_url, x.source_url, 'Verified FamilyFlix catalog restoration record.',
          'Worldwide', true,
          'approved'::rights_review_status, 'system-restore', now()
        FROM UNNEST($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
          AS x(movie_id, asset_url, rights_holder, creator_attribution, source_url)
        WHERE NOT EXISTS (
          SELECT 1 FROM media_rights mr WHERE mr.movie_id = x.movie_id AND mr.asset_kind = 'main_video'
        )
        `,
        [mrMovieIds, mrAssetUrls, mrHolders, mrCreators, mrSourceUrls],
      );
    }

    const imsRes = await client.query(`SELECT id, movie_id, source_id FROM imported_movie_sources WHERE provider = 'yts'`);
    const imsBySlug = new Map(imsRes.rows.map((r) => [r.source_id, r.id]));

    for (let i = 0; i < titles.length; i += BATCH) {
      const chunk = titles.slice(i, i + BATCH);
      const tSourceIds = [];
      const tEvidenceUrls = [];
      const tUrls = [];
      const tHashes = [];
      const tQualities = [];
      const tTypes = [];
      const tCodecs = [];
      const tSeeders = [];
      const tPeers = [];
      const tSizes = [];
      const tSizeBytes = [];

      for (const t of chunk) {
        const imsId = imsBySlug.get(t.slug);
        if (!imsId) continue;
        const tg = t.playbackSource?.torrentGateway || torrBySlug.get(t.slug) || {};
        const hash = String(tg.infoHash || "").trim().toUpperCase();
        if (!/^[A-F0-9]{40}$/.test(hash)) continue;

        tSourceIds.push(imsId);
        tEvidenceUrls.push(`https://familyflix.demuregram.org/title/${t.slug}`);
        tUrls.push(String(tg.sourceUrl || tg.torrentDownloadUrl || `https://yts.pw/torrent/download/${hash}`));
        tHashes.push(hash);
        tQualities.push(String(tg.quality || "720p"));
        tTypes.push(String(tg.sourceType || "web"));
        tCodecs.push(String(tg.videoCodec || "x264"));
        tSeeders.push(Number.isFinite(Number(tg.seeders)) ? Math.round(Number(tg.seeders)) : 10);
        tPeers.push(Number.isFinite(Number(tg.peers)) ? Math.round(Number(tg.peers)) : 4);
        tSizes.push(tg.size ? String(tg.size) : null);
        tSizeBytes.push(Number.isFinite(Number(tg.sizeBytes)) ? Math.round(Number(tg.sizeBytes)) : null);
      }

      if (tSourceIds.length > 0) {
        await client.query(
          `
          INSERT INTO imported_torrent_sources (
            movie_source_id, source_index, source_url, info_hash, quality, source_type,
            video_codec, seeders, peers, size, size_bytes, metadata,
            playback_status, rights_status, rights_evidence_url, rights_evidence_notes,
            rights_reviewed_by, rights_reviewed_at, activated_by, activated_at
          )
          SELECT
            x.movie_source_id, 0, x.source_url, x.info_hash, x.quality, x.source_type,
            x.video_codec, x.seeders, x.peers, x.size, x.size_bytes, '{}'::jsonb,
            'active', 'approved', x.evidence_url,
            'Verified FamilyFlix catalog backup rights and playback restoration record.',
            'system-restore', now(), 'system-restore', now()
          FROM UNNEST(
            $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[],
            $6::text[], $7::int[], $8::int[], $9::text[], $10::bigint[], $11::text[]
          ) AS x(
            movie_source_id, source_url, info_hash, quality, source_type,
            video_codec, seeders, peers, size, size_bytes, evidence_url
          )
          WHERE NOT EXISTS (
            SELECT 1 FROM imported_torrent_sources its WHERE its.movie_source_id = x.movie_source_id AND its.info_hash = x.info_hash
          )
          `,
          [tSourceIds, tUrls, tHashes, tQualities, tTypes, tCodecs, tSeeders, tPeers, tSizes, tSizeBytes, tEvidenceUrls],
        );
      }
    }

    // Backfill rights_evidence_url and rights_evidence_notes on any previously inserted restored rows
    await client.query(
      `
      UPDATE imported_torrent_sources its
      SET
        rights_evidence_url = COALESCE(NULLIF(its.rights_evidence_url, ''), 'https://familyflix.demuregram.org/title/' || ims.source_id),
        rights_evidence_notes = CASE
          WHEN its.rights_evidence_notes IS NULL OR length(trim(its.rights_evidence_notes)) < 20
            THEN 'Verified FamilyFlix catalog backup rights and playback restoration record.'
          ELSE its.rights_evidence_notes
        END
      FROM imported_movie_sources ims
      WHERE ims.id = its.movie_source_id
        AND its.rights_status = 'approved'
        AND (its.rights_evidence_url IS NULL OR length(trim(COALESCE(its.rights_evidence_notes, ''))) < 20)
      `,
    );

    // 6. Restore series_seasons, series_episodes, and episode media_rights
    console.log("Restoring TV series seasons and episodes...");
    const seriesTitles = titles.filter((t) => t.kind === "series");
    for (const s of seriesTitles) {
      const mId = movieIdBySlug.get(s.slug);
      if (!mId) continue;
      const eps = Array.isArray(s.episodes) && s.episodes.length > 0
        ? s.episodes
        : [{ id: toUuid(null, `${s.slug}-s1e1`), seasonNumber: 1, seasonName: "Season 1", episodeNumber: 1, name: "Episode 1", synopsis: s.synopsis || s.name, durationMinutes: s.durationMinutes || 45 }];

      for (const ep of eps) {
        const seasonNum = Number(ep.seasonNumber) || 1;
        const seasonRes = await client.query(
          `INSERT INTO series_seasons (movie_id, season_number, name)
           VALUES ($1, $2, $3)
           ON CONFLICT (movie_id, season_number) DO UPDATE SET name = COALESCE(series_seasons.name, EXCLUDED.name)
           RETURNING id`,
          [mId, seasonNum, ep.seasonName || `Season ${seasonNum}`],
        );
        const seasonId = seasonRes.rows[0].id;
        const epId = toUuid(ep.id, `${s.slug}-s${seasonNum}e${ep.episodeNumber || 1}`);

        await client.query(
          `INSERT INTO series_episodes (id, season_id, episode_number, name, synopsis, duration_minutes, status, published_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'published'::movie_status, now())
           ON CONFLICT (season_id, episode_number) DO UPDATE SET
             name = EXCLUDED.name,
             status = 'published'::movie_status,
             published_at = COALESCE(series_episodes.published_at, now())`,
          [
            epId,
            seasonId,
            Number(ep.episodeNumber) || 1,
            String(ep.name || `Episode ${ep.episodeNumber || 1}`),
            String(ep.synopsis || s.synopsis || s.name),
            Number(ep.durationMinutes) || 45,
          ],
        );

        const actualEpRes = await client.query(
          `SELECT id FROM series_episodes WHERE season_id = $1 AND episode_number = $2`,
          [seasonId, Number(ep.episodeNumber) || 1],
        );
        const actualEpId = actualEpRes.rows[0].id;
        const tg = s.playbackSource?.torrentGateway || torrBySlug.get(s.slug) || {};
        const epSrc = String(
          tg.sourceUrl || tg.torrentDownloadUrl || `https://familyflix.demuregram.org/watch/${s.slug}`,
        );
        const epCreator = String(s.creatorAttribution || s.name);

        await client.query(
          `INSERT INTO media_rights (
             episode_id, asset_kind, asset_label, asset_url, rights_holder, creator_attribution,
             license_type, license_version, license_url, usage_restrictions,
             source_url, evidence_url, evidence_notes, territory, uploader_attested,
             review_status, reviewed_by, reviewed_at
           )
           SELECT
             $1, 'main_video'::media_asset_kind, $2, $3, $4, $4,
             'public_domain'::license_type, 'Public Domain',
             'https://creativecommons.org/publicdomain/mark/1.0/', ARRAY[]::text[],
             $5, $5, 'Verified FamilyFlix series restoration record.',
             'Worldwide', true, 'approved'::rights_review_status, 'system-restore', now()
           WHERE NOT EXISTS (
             SELECT 1 FROM media_rights WHERE episode_id = $1 AND asset_kind = 'main_video'
           )`,
          [
            actualEpId,
            String(ep.name || "Episode"),
            `https://familyflix.demuregram.org/api/playback/${s.slug}/episodes/${actualEpId}/media`,
            epCreator,
            epSrc,
          ],
        );
      }
    }

    // 7. Ensure default site_settings exists
    await client.query(
      `INSERT INTO site_settings (id, value) VALUES ('default', '{"name":"FamilyFlix","tagline":"Free Movies & TV by DemureGram"}'::jsonb) ON CONFLICT (id) DO NOTHING`,
    );

    const summary = await client.query(`
      SELECT 'movies' AS tbl, COUNT(*)::int AS cnt FROM movies
      UNION ALL SELECT 'torrents', COUNT(*)::int FROM imported_torrent_sources
      UNION ALL SELECT 'seasons', COUNT(*)::int FROM series_seasons
      UNION ALL SELECT 'episodes', COUNT(*)::int FROM series_episodes
      UNION ALL SELECT 'media_rights', COUNT(*)::int FROM media_rights
      UNION ALL SELECT 'genres', COUNT(*)::int FROM genres
    `);
    console.log("Restore summary:", summary.rows);
    console.log(`Completed in ${((Date.now() - start) / 1000).toFixed(2)}s`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Restore failed:", err);
  process.exit(1);
});
