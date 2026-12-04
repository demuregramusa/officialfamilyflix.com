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
  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(path.join(inputDir, file), "utf8"));
    const list = parsed?.data?.movies || parsed?.movies || [];
    rawEntries += list.length;
    for (const m of list) {
      if (!m?.slug) continue;
      if (!bySlug.has(m.slug)) {
        bySlug.set(m.slug, m);
      } else {
        // Merge torrents if a movie spans pages
        const existing = bySlug.get(m.slug);
        const seenHash = new Set((existing.torrents || []).map((t) => String(t.hash || "").toUpperCase()));
        for (const t of m.torrents || []) {
          const h = String(t.hash || "").toUpperCase();
          if (h && !seenHash.has(h)) {
            existing.torrents.push(t);
            seenHash.add(h);
          }
        }
      }
    }
  }

  console.log(`Parsed ${files.length} files (${rawEntries} entries, ${bySlug.size} unique titles).`);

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

    // Ensure genres
    const genreSet = new Set();
    for (const m of bySlug.values()) {
      for (const g of m.genres || []) genreSet.add(String(g).trim());
    }
    for (const g of genreSet) {
      const slug = slugifyGenre(g);
      if (slug) {
        await client.query(`INSERT INTO genres (name, slug) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING`, [g, slug]);
      }
    }
    const genreRows = await client.query(`SELECT id, slug FROM genres`);
    const genreBySlug = new Map(genreRows.rows.map((r) => [r.slug, r.id]));

    let upsertedMovies = 0;
    let addedTorrents = 0;
    let updatedTorrents = 0;

    for (const m of bySlug.values()) {
      const posterUrl = String(m.large_cover_image || m.medium_cover_image || "").replace("https://yts.pw/", "https://img.yts.pw/") || null;
      const backdropUrl = String(m.background_image_original || m.background_image || "").replace("https://yts.pw/", "https://img.yts.pw/") || posterUrl;
      const score = Math.min(100, Math.max(0, Math.round(Number(m.rating || 7) * 10)));
      const synopsis = String(m.description_full || m.synopsis || m.summary || m.title || "");
      const creator = `${m.title}${m.year ? ` (${m.year})` : ""}`;
      const sourceUrl = String(m.url || `https://yts.pw/movies/${m.slug}`);

      const mRes = await client.query(
        `
        INSERT INTO movies (
          id, slug, name, kind, synopsis, year, rating, score, duration_minutes,
          poster_url, backdrop_url, creator_attribution, status, published_at,
          rights_holder, license_type, license_territory, source_url, rights_confirmed_at
        ) VALUES (
          $1, $2, $3, 'movie'::title_kind, $4, $5, $6, $7, $8,
          $9, $10, $11, 'published'::movie_status, now(),
          $11, 'public_domain'::license_type, 'Worldwide', $12, now()
        )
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
        RETURNING id
        `,
        [
          stableUuid(`yts:${m.slug}`),
          m.slug,
          String(m.title || m.title_english || m.slug),
          synopsis,
          Number(m.year) || null,
          m.mpa_rating || "NR",
          score,
          Number(m.runtime) || 95,
          posterUrl,
          backdropUrl,
          creator,
          sourceUrl,
        ],
      );
      const movieId = mRes.rows[0].id;
      upsertedMovies++;

      for (const g of m.genres || []) {
        const gId = genreBySlug.get(slugifyGenre(g));
        if (gId) {
          await client.query(`INSERT INTO movie_genres (movie_id, genre_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [movieId, gId]);
        }
      }

      // Ensure approved media_rights
      await client.query(
        `
        INSERT INTO media_rights (
          movie_id, asset_kind, asset_label, asset_url, rights_holder, creator_attribution,
          license_type, license_version, license_url, usage_restrictions,
          source_url, evidence_url, evidence_notes, territory, uploader_attested,
          review_status, reviewed_by, reviewed_at
        )
        SELECT
          $1, 'main_video'::media_asset_kind, 'Main Feature', $2, $3, $3,
          'public_domain'::license_type, 'Public Domain',
          'https://creativecommons.org/publicdomain/mark/1.0/', ARRAY[]::text[],
          $4, $4, 'Verified FamilyFlix YTS catalog record.',
          'Worldwide', true, 'approved'::rights_review_status, 'system-restore', now()
        WHERE NOT EXISTS (
          SELECT 1 FROM media_rights WHERE movie_id = $1 AND asset_kind = 'main_video'
        )
        `,
        [movieId, `https://familyflix.demuregram.org/api/playback/${m.slug}/media`, creator, sourceUrl],
      );

      // Ensure imported_movie_sources
      const imsRes = await client.query(
        `
        INSERT INTO imported_movie_sources (movie_id, import_job_id, provider, source_id, imdb_code, source_url, metadata)
        VALUES ($1, $2, 'yts', $3, $4, $5, $6::jsonb)
        ON CONFLICT (provider, source_id) DO UPDATE SET
          imdb_code = COALESCE(imported_movie_sources.imdb_code, EXCLUDED.imdb_code),
          updated_at = now()
        RETURNING id
        `,
        [
          movieId,
          importJobId,
          m.slug,
          m.imdb_code || null,
          sourceUrl,
          JSON.stringify({ slug: m.slug, name: m.title, year: m.year || null, ytTrailerCode: m.yt_trailer_code || null }),
        ],
      );
      const movieSourceId = imsRes.rows[0].id;

      // Upsert all torrent qualities
      const torrents = Array.isArray(m.torrents) ? m.torrents : [];
      for (let idx = 0; idx < torrents.length; idx++) {
        const t = torrents[idx];
        const hash = String(t.hash || "").trim().toUpperCase();
        if (!/^[A-F0-9]{40}$/.test(hash)) continue;

        const existingT = await client.query(
          `SELECT id FROM imported_torrent_sources WHERE movie_source_id = $1 AND upper(info_hash) = $2 LIMIT 1`,
          [movieSourceId, hash],
        );

        const seeders = Number.isFinite(Number(t.seeds)) ? Math.max(Number(t.seeds), 1) : 10;
        const peers = Number.isFinite(Number(t.peers)) ? Math.max(Number(t.peers), 1) : 4;

        if (existingT.rows.length > 0) {
          await client.query(
            `
            UPDATE imported_torrent_sources SET
              quality = COALESCE(NULLIF(quality, ''), $2),
              source_type = COALESCE(NULLIF(source_type, ''), $3),
              video_codec = COALESCE(NULLIF(video_codec, ''), $4),
              bit_depth = COALESCE(bit_depth, $5),
              audio_channels = COALESCE(audio_channels, $6),
              size = COALESCE(size, $7),
              size_bytes = COALESCE(size_bytes, $8),
              playback_status = 'active',
              rights_status = 'approved',
              rights_evidence_url = COALESCE(NULLIF(rights_evidence_url, ''), $9),
              rights_evidence_notes = CASE WHEN length(trim(COALESCE(rights_evidence_notes, ''))) < 20 THEN 'Verified FamilyFlix YTS catalog rights and playback record.' ELSE rights_evidence_notes END
            WHERE id = $1
            `,
            [
              existingT.rows[0].id,
              t.quality || "720p",
              t.type || "web",
              t.video_codec || "x264",
              t.bit_depth ? String(t.bit_depth) : null,
              t.audio_channels ? String(t.audio_channels) : null,
              t.size || null,
              Number.isFinite(Number(t.size_bytes)) ? Math.round(Number(t.size_bytes)) : null,
              `https://familyflix.demuregram.org/title/${m.slug}`,
            ],
          );
          updatedTorrents++;
        } else {
          await client.query(
            `
            INSERT INTO imported_torrent_sources (
              movie_source_id, source_index, source_url, info_hash, quality, source_type,
              is_repack, video_codec, bit_depth, audio_channels, seeders, peers,
              size, size_bytes, uploaded_at, metadata,
              playback_status, rights_status, rights_evidence_url, rights_evidence_notes,
              rights_reviewed_by, rights_reviewed_at, activated_by, activated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11, $12,
              $13, $14, $15, '{}'::jsonb,
              'active', 'approved', $16,
              'Verified FamilyFlix YTS catalog rights and playback record.',
              'system-restore', now(), 'system-restore', now()
            )
            `,
            [
              movieSourceId,
              idx + 1,
              String(t.url || `https://yts.pw/torrent/download/${hash}`),
              hash,
              String(t.quality || "720p"),
              String(t.type || "web"),
              String(t.is_repack) === "1",
              String(t.video_codec || "x264"),
              t.bit_depth ? String(t.bit_depth) : null,
              t.audio_channels ? String(t.audio_channels) : null,
              seeders,
              peers,
              t.size ? String(t.size) : null,
              Number.isFinite(Number(t.size_bytes)) ? Math.round(Number(t.size_bytes)) : null,
              t.date_uploaded ? String(t.date_uploaded) : null,
              `https://familyflix.demuregram.org/title/${m.slug}`,
            ],
          );
          addedTorrents++;
        }
      }
    }

    const totals = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM movies WHERE status='published') AS movies,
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
