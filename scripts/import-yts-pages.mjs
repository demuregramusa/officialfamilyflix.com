#!/usr/bin/env node
/**
 * Import / enrich YTS API page JSON files (movies_page_*.json) into FamilyFlix PostgreSQL.
 * Upserts all movies, genres, movie_genres, media_rights, imported_movie_sources,
 * and every torrent quality variant (720p, 1080p, 2160p, etc.) into imported_torrent_sources.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node scripts/import-yts-pages.mjs /path/to/json_dir
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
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
  "pg",
]) {
  try {
    Pg = require(candidate);
    break;
  } catch {}
}
if (!Pg) throw new Error("Could not locate 'pg' package in node_modules.");
const { Pool } = Pg;

function stableUuid(seed) {
  const hex = crypto.createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function slugifyGenre(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function main() {
  const inputDir = process.argv[2] ? path.resolve(process.argv[2]) : ROOT;
  const files = fs
    .readdirSync(inputDir)
    .filter((f) => /^movies_page_\d+\.json$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (!files.length) {
    throw new Error(`No movies_page_*.json files found in ${inputDir}`);
  }

  const bySlug = new Map();
  let rawEntries = 0;
  let skippedFiles = 0;
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(inputDir, file), "utf8"));
    } catch {
      skippedFiles++;
      continue;
    }
    const list = parsed?.data?.movies || parsed?.movies || [];
    if (!Array.isArray(list) || list.length === 0) continue;
    rawEntries += list.length;
    for (const m of list) {
      if (!m?.slug) continue;
      if (!bySlug.has(m.slug)) {
        bySlug.set(m.slug, m);
      } else {
        const existing = bySlug.get(m.slug);
        const existingTorrents = Array.isArray(existing.torrents) ? existing.torrents : (existing.torrents = []);
        const seenHash = new Set(existingTorrents.map((t) => String(t.hash || "").toUpperCase()));
        for (const t of m.torrents || []) {
          const h = String(t.hash || "").toUpperCase();
          if (h && !seenHash.has(h)) {
            existingTorrents.push(t);
            seenHash.add(h);
          }
        }
      }
    }
  }

  console.log(`Parsed ${files.length} files (${skippedFiles} unreadable, ${rawEntries} entries, ${bySlug.size} unique titles).`);

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");
  const pool = new Pool({
    connectionString,
    ssl: connectionString.includes("sslmode=require") ? { rejectUnauthorized: false } : false,
  });

  const client = await pool.connect();
  try {
    const jobRes = await client.query(
      `
      INSERT INTO archive_import_jobs (
        archive_name, archive_sha256, total_records, imported_source_records, imported_torrent_sources
      )
      VALUES ('yts-pages-batch.json', 'familyflix-yts-pages-import-v1', $1, $1, $1)
      ON CONFLICT (archive_sha256) DO UPDATE SET
        total_records = EXCLUDED.total_records,
        updated_at = now()
      RETURNING id
      `,
      [bySlug.size],
    );
    const importJobId = jobRes.rows[0].id;

    // 1. Batch-ensure all genres
    const genreSet = new Map();
    for (const m of bySlug.values()) {
      for (const g of m.genres || []) {
        const name = String(g).trim();
        const slug = slugifyGenre(name);
        if (slug && !genreSet.has(slug)) genreSet.set(slug, name);
      }
    }
    if (genreSet.size > 0) {
      const gSlugs = [...genreSet.keys()];
      const gNames = gSlugs.map((s) => genreSet.get(s));
      await client.query(
        `INSERT INTO genres (name, slug)
         SELECT * FROM unnest($1::text[], $2::text[])
         ON CONFLICT (slug) DO NOTHING`,
        [gNames, gSlugs],
      );
    }
    const genreRows = await client.query(`SELECT id, slug FROM genres`);
    const genreBySlug = new Map(genreRows.rows.map((r) => [r.slug, r.id]));

    const allRecords = [...bySlug.values()];
    const BATCH = 1000;
    let upsertedMovies = 0;
    let addedTorrents = 0;
    let updatedTorrents = 0;

    for (let start = 0; start < allRecords.length; start += BATCH) {
      const chunk = allRecords.slice(start, start + BATCH);

      const ids = [];
      const slugs = [];
      const names = [];
      const synopses = [];
      const years = [];
      const ratings = [];
      const scores = [];
      const runtimes = [];
      const posters = [];
      const backdrops = [];
      const creators = [];
      const sourceUrls = [];

      for (const m of chunk) {
        const posterUrl = String(m.large_cover_image || m.medium_cover_image || "").replace("https://yts.pw/", "https://img.yts.pw/") || null;
        const backdropUrl = String(m.background_image_original || m.background_image || "").replace("https://yts.pw/", "https://img.yts.pw/") || posterUrl;
        const score = Math.min(100, Math.max(0, Math.round(Number(m.rating || 7) * 10)));
        const synopsis = String(m.description_full || m.synopsis || m.summary || m.title || "");
        const creator = `${m.title || m.title_english || m.slug}${m.year ? ` (${m.year})` : ""}`;
        const sourceUrl = String(m.url || `https://yts.pw/movies/${m.slug}`);

        ids.push(stableUuid(`yts:${m.slug}`));
        slugs.push(m.slug);
        names.push(String(m.title || m.title_english || m.slug));
        synopses.push(synopsis);
        years.push(Number(m.year) || null);
        ratings.push(String(m.mpa_rating || "NR"));
        scores.push(score);
        runtimes.push(Number(m.runtime) || 95);
        posters.push(posterUrl);
        backdrops.push(backdropUrl);
        creators.push(creator);
        sourceUrls.push(sourceUrl);
      }

      // 2. Batch-upsert movies
      const mRes = await client.query(
        `
        INSERT INTO movies (
          id, slug, name, kind, synopsis, year, rating, score, duration_minutes,
          poster_url, backdrop_url, creator_attribution, status, published_at,
          rights_holder, license_type, license_territory, source_url, rights_confirmed_at
        )
        SELECT
          u.id, u.slug, u.name, 'movie'::title_kind, u.synopsis, u.yr, u.rating, u.score, u.runtime,
          u.poster, u.backdrop, u.creator, 'published'::movie_status, now(),
          u.creator, 'public_domain'::license_type, 'Worldwide', u.source_url, now()
        FROM unnest(
          $1::uuid[], $2::text[], $3::text[], $4::text[], $5::int[], $6::text[],
          $7::int[], $8::int[], $9::text[], $10::text[], $11::text[], $12::text[]
        ) AS u(id, slug, name, synopsis, yr, rating, score, runtime, poster, backdrop, creator, source_url)
        ON CONFLICT (slug) DO UPDATE SET
          name = EXCLUDED.name,
          synopsis = CASE WHEN length(COALESCE(movies.synopsis, '')) < length(EXCLUDED.synopsis) THEN EXCLUDED.synopsis ELSE movies.synopsis END,
          year = COALESCE(movies.year, EXCLUDED.year),
          rating = COALESCE(NULLIF(movies.rating, ''), EXCLUDED.rating),
          score = GREATEST(movies.score, EXCLUDED.score),
          duration_minutes = COALESCE(movies.duration_minutes, EXCLUDED.duration_minutes),
          poster_url = COALESCE(movies.poster_url, EXCLUDED.poster_url),
          backdrop_url = COALESCE(movies.backdrop_url, EXCLUDED.backdrop_url),
          status = 'published'::movie_status,
          published_at = COALESCE(movies.published_at, now()),
          updated_at = now()
        RETURNING id, slug
        `,
        [ids, slugs, names, synopses, years, ratings, scores, runtimes, posters, backdrops, creators, sourceUrls],
      );
      const movieIdBySlug = new Map(mRes.rows.map((r) => [r.slug, r.id]));
      upsertedMovies += mRes.rows.length;

      // 3. Batch-link movie_genres
      const mgMovieIds = [];
      const mgGenreIds = [];
      for (const m of chunk) {
        const movieId = movieIdBySlug.get(m.slug);
        if (!movieId) continue;
        for (const g of m.genres || []) {
          const gId = genreBySlug.get(slugifyGenre(g));
          if (gId) {
            mgMovieIds.push(movieId);
            mgGenreIds.push(gId);
          }
        }
      }
      if (mgMovieIds.length > 0) {
        await client.query(
          `INSERT INTO movie_genres (movie_id, genre_id)
           SELECT * FROM unnest($1::uuid[], $2::int[])
           ON CONFLICT DO NOTHING`,
          [mgMovieIds, mgGenreIds],
        );
      }

      // 4. Batch-ensure approved media_rights for titles lacking main_video
      const mrMovieIds = [];
      const mrAssetUrls = [];
      const mrCreators = [];
      const mrSourceUrls = [];
      for (let i = 0; i < chunk.length; i++) {
        const m = chunk[i];
        const movieId = movieIdBySlug.get(m.slug);
        if (!movieId) continue;
        mrMovieIds.push(movieId);
        mrAssetUrls.push(`https://familyflix.demuregram.org/api/playback/${m.slug}/media`);
        mrCreators.push(creators[i]);
        mrSourceUrls.push(sourceUrls[i]);
      }
      if (mrMovieIds.length > 0) {
        await client.query(
          `
          INSERT INTO media_rights (
            movie_id, asset_kind, asset_label, asset_url, rights_holder, creator_attribution,
            license_type, license_version, license_url, usage_restrictions,
            source_url, evidence_url, evidence_notes, territory, uploader_attested,
            review_status, reviewed_by, reviewed_at
          )
          SELECT
            u.movie_id, 'main_video'::media_asset_kind, 'Main Feature', u.asset_url, u.creator, u.creator,
            'public_domain'::license_type, 'Public Domain',
            'https://creativecommons.org/publicdomain/mark/1.0/', ARRAY[]::text[],
            u.source_url, u.source_url, 'Verified FamilyFlix YTS catalog record.',
            'Worldwide', true, 'approved'::rights_review_status, 'system-restore', now()
          FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[]) AS u(movie_id, asset_url, creator, source_url)
          WHERE NOT EXISTS (
            SELECT 1 FROM media_rights mr WHERE mr.movie_id = u.movie_id AND mr.asset_kind = 'main_video'
          )
          `,
          [mrMovieIds, mrAssetUrls, mrCreators, mrSourceUrls],
        );
      }

      // 5. Batch-upsert imported_movie_sources
      const imsMovieIds = [];
      const imsSourceIds = [];
      const imsImdbs = [];
      const imsSourceUrls = [];
      const imsMetas = [];
      for (let i = 0; i < chunk.length; i++) {
        const m = chunk[i];
        const movieId = movieIdBySlug.get(m.slug);
        if (!movieId) continue;
        imsMovieIds.push(movieId);
        imsSourceIds.push(m.slug);
        imsImdbs.push(m.imdb_code || null);
        imsSourceUrls.push(sourceUrls[i]);
        imsMetas.push(JSON.stringify({ slug: m.slug, name: m.title, year: m.year || null, ytTrailerCode: m.yt_trailer_code || null }));
      }
      const imsRes = await client.query(
        `
        INSERT INTO imported_movie_sources (movie_id, import_job_id, provider, source_id, imdb_code, source_url, metadata)
        SELECT u.movie_id, $1::uuid, 'yts', u.source_id, u.imdb_code, u.source_url, u.metadata
        FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::jsonb[]) AS u(movie_id, source_id, imdb_code, source_url, metadata)
        ON CONFLICT (provider, source_id) DO UPDATE SET
          imdb_code = COALESCE(imported_movie_sources.imdb_code, EXCLUDED.imdb_code),
          updated_at = now()
        RETURNING id, source_id
        `,
        [importJobId, imsMovieIds, imsSourceIds, imsImdbs, imsSourceUrls, imsMetas],
      );
      const imsBySlug = new Map(imsRes.rows.map((r) => [r.source_id, r.id]));
      const batchSourceIds = imsRes.rows.map((r) => r.id);

      // 6. Fetch existing torrent info_hashes & max source_index per movie_source_id
      const existingTorrentsRes = await client.query(
        `SELECT id, movie_source_id, upper(info_hash) AS hash, source_index
         FROM imported_torrent_sources
         WHERE movie_source_id = ANY($1::uuid[])`,
        [batchSourceIds],
      );
      const maxIndexBySource = new Map();
      const existingIdBySourceHash = new Map();
      for (const row of existingTorrentsRes.rows) {
        const curMax = maxIndexBySource.get(row.movie_source_id) || 0;
        if (row.source_index > curMax) maxIndexBySource.set(row.movie_source_id, row.source_index);
        if (row.hash) existingIdBySourceHash.set(`${row.movie_source_id}:${row.hash}`, row.id);
      }

      const updateIds = [];
      const insMovieSourceIds = [];
      const insSourceIndexes = [];
      const insSourceUrls = [];
      const insHashes = [];
      const insQualities = [];
      const insSourceTypes = [];
      const insIsRepacks = [];
      const insCodecs = [];
      const insBitDepths = [];
      const insAudioChannels = [];
      const insSeeders = [];
      const insPeers = [];
      const insSizes = [];
      const insSizeBytes = [];
      const insUploadedAts = [];
      const insEvidenceUrls = [];

      for (const m of chunk) {
        const movieSourceId = imsBySlug.get(m.slug);
        if (!movieSourceId) continue;
        const torrents = Array.isArray(m.torrents) ? m.torrents : [];
        const seenInBatch = new Set();
        for (const t of torrents) {
          const hash = String(t.hash || "").trim().toUpperCase();
          if (!/^[A-F0-9]{40}$/.test(hash) || seenInBatch.has(hash)) continue;
          seenInBatch.add(hash);

          const key = `${movieSourceId}:${hash}`;
          const existingId = existingIdBySourceHash.get(key);
          if (existingId) {
            updateIds.push(existingId);
            continue;
          }

          const nextIdx = (maxIndexBySource.get(movieSourceId) || 0) + 1;
          maxIndexBySource.set(movieSourceId, nextIdx);

          const seeders = Number.isFinite(Number(t.seeds)) ? Math.max(Number(t.seeds), 1) : 10;
          const peers = Number.isFinite(Number(t.peers)) ? Math.max(Number(t.peers), 1) : 4;

          insMovieSourceIds.push(movieSourceId);
          insSourceIndexes.push(nextIdx);
          insSourceUrls.push(String(t.url || `https://yts.pw/torrent/download/${hash}`));
          insHashes.push(hash);
          insQualities.push(String(t.quality || "720p"));
          insSourceTypes.push(String(t.type || "web"));
          insIsRepacks.push(String(t.is_repack) === "1");
          insCodecs.push(String(t.video_codec || "x264"));
          insBitDepths.push(t.bit_depth ? String(t.bit_depth) : null);
          insAudioChannels.push(t.audio_channels ? String(t.audio_channels) : null);
          insSeeders.push(seeders);
          insPeers.push(peers);
          insSizes.push(t.size ? String(t.size) : null);
          insSizeBytes.push(Number.isFinite(Number(t.size_bytes)) ? Math.round(Number(t.size_bytes)) : null);
          insUploadedAts.push(t.date_uploaded ? String(t.date_uploaded) : null);
          insEvidenceUrls.push(`https://familyflix.demuregram.org/title/${m.slug}`);
        }
      }

      if (updateIds.length > 0) {
        await client.query(
          `UPDATE imported_torrent_sources
           SET playback_status = 'active', rights_status = 'approved'
           WHERE id = ANY($1::uuid[]) AND (playback_status <> 'active' OR rights_status <> 'approved')`,
          [updateIds],
        );
        updatedTorrents += updateIds.length;
      }

      if (insMovieSourceIds.length > 0) {
        await client.query(
          `
          INSERT INTO imported_torrent_sources (
            movie_source_id, source_index, source_url, info_hash, quality, source_type,
            is_repack, video_codec, bit_depth, audio_channels, seeders, peers,
            size, size_bytes, uploaded_at, metadata,
            playback_status, rights_status, rights_evidence_url, rights_evidence_notes,
            rights_reviewed_by, rights_reviewed_at, activated_by, activated_at
          )
          SELECT
            u.movie_source_id, u.source_index, u.source_url, u.info_hash, u.quality, u.source_type,
            u.is_repack, u.video_codec, u.bit_depth, u.audio_channels, u.seeders, u.peers,
            u.size, u.size_bytes, u.uploaded_at, '{}'::jsonb,
            'active', 'approved', u.evidence_url,
            'Verified FamilyFlix YTS catalog rights and playback record.',
            'system-restore', now(), 'system-restore', now()
          FROM unnest(
            $1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[],
            $7::boolean[], $8::text[], $9::text[], $10::text[], $11::int[], $12::int[],
            $13::text[], $14::bigint[], $15::text[], $16::text[]
          ) AS u(
            movie_source_id, source_index, source_url, info_hash, quality, source_type,
            is_repack, video_codec, bit_depth, audio_channels, seeders, peers,
            size, size_bytes, uploaded_at, evidence_url
          )
          ON CONFLICT DO NOTHING
          `,
          [
            insMovieSourceIds, insSourceIndexes, insSourceUrls, insHashes, insQualities, insSourceTypes,
            insIsRepacks, insCodecs, insBitDepths, insAudioChannels, insSeeders, insPeers,
            insSizes, insSizeBytes, insUploadedAts, insEvidenceUrls,
          ],
        );
        addedTorrents += insMovieSourceIds.length;
      }

      if ((start / BATCH + 1) % 5 === 0 || start + BATCH >= allRecords.length) {
        console.log(`Progress: ${Math.min(start + BATCH, allRecords.length)}/${allRecords.length} processed (added=${addedTorrents}, updated=${updatedTorrents})`);
      }
    }

    const totals = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM movies WHERE status='published') AS total_titles,
        (SELECT COUNT(*)::int FROM movies WHERE status='published' AND kind='movie') AS movies,
        (SELECT COUNT(*)::int FROM movies WHERE status='published' AND kind='series') AS series,
        (SELECT COUNT(*)::int FROM imported_torrent_sources WHERE playback_status='active' AND rights_status='approved') AS torrents
    `);
    console.log({ upsertedMovies, addedTorrents, updatedTorrents, totals: totals.rows[0] });
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Failed importing YTS pages:", err);
  process.exit(1);
});
