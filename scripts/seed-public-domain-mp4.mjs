/**
 * Idempotent PostgreSQL seeder for the 62 curated direct-HTTPS MP4 films from
 * artifacts/familyflix/src/lib/public-domain.ts (+ 2 Library of Congress HLS films).
 *
 * Inserts or updates rows in:
 *   - movies (status='published')
 *   - genres & movie_genres
 *   - media_rights (asset_kind='main_video', review_status='approved')
 *   - video_assets (provider='manual', status='ready', mp4_url / hls_url)
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node scripts/seed-public-domain-mp4.mjs
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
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
  } catch {
    /* try next */
  }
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

function parseDurationMinutes(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(1, Math.round(raw));
  const str = String(raw || "");
  const h = /(\d+)\s*h/i.exec(str);
  const m = /(\d+)\s*m/i.exec(str);
  const total = (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
  return total > 0 ? total : 90;
}

function loadPublicDomainFilms() {
  const filePath = path.join(ROOT, "artifacts", "familyflix", "src", "lib", "public-domain.ts");
  const raw = fs.readFileSync(filePath, "utf8");
  const idx = raw.indexOf("export const publicDomainFilms");
  if (idx === -1) throw new Error("Could not find publicDomainFilms export");
  let code = raw.slice(idx).replace(/export const publicDomainFilms:\s*PublicDomainFilm\[\]\s*=/, "globalThis.__FILMS__ =");
  const nextExportIdx = code.indexOf("\nexport ");
  if (nextExportIdx !== -1) code = code.slice(0, nextExportIdx);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  if (!Array.isArray(ctx.__FILMS__)) throw new Error("Failed to evaluate publicDomainFilms");
  return ctx.__FILMS__;
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is required");

  const films = loadPublicDomainFilms();
  console.log(`Loaded ${films.length} curated public-domain Archive.org films.`);

  const locFilms = [
    {
      slug: "a-trip-down-market-street-1906",
      name: "A Trip Down Market Street Before the Fire",
      year: 1906,
      tagline: "A rare 1906 ride through San Francisco four days before the great earthquake.",
      synopsis:
        "A silent camera ride through Market Street, filmed on April 14, 1906, four days before the earthquake and fire. Library of Congress public-domain digital viewing copy.",
      genres: ["Documentary", "History"],
      cast: [],
      creator: "Miles Brothers (Library of Congress)",
      rating: "NR",
      score: 90,
      durationMinutes: 10,
      image: "photo-1449824913935-59a10b8d2000",
      featured: false,
      hlsUrl: "https://tile.loc.gov/streaming-services/iiif/service:mbrs:ntscrm:00015143:00015143/full/full/0/full/default.m3u8",
      mp4Url: null,
      sourceUrl: "https://www.loc.gov/item/00694408/",
      license: "public_domain",
      licenseUrl: "https://creativecommons.org/publicdomain/mark/1.0/",
    },
    {
      slug: "san-francisco-earthquake-and-fire-1906",
      name: "San Francisco Earthquake and Fire (April 18, 1906)",
      year: 1906,
      tagline: "Historic footage documenting San Francisco and Oakland in 1906.",
      synopsis:
        "Silent actuality footage documenting the aftermath of the 1906 earthquake and fire in San Francisco and Oakland. Library of Congress public-domain digital viewing copy.",
      genres: ["Documentary", "History"],
      cast: [],
      creator: "Library of Congress Motion Picture Division",
      rating: "NR",
      score: 88,
      durationMinutes: 13,
      image: "photo-1477959858617-67f85cf4f1df",
      featured: false,
      hlsUrl: "https://tile.loc.gov/streaming-services/iiif/service:mbrs:ntscrm:00007947:00007947/full/full/0/full/default.m3u8",
      mp4Url: null,
      sourceUrl: "https://www.loc.gov/item/00694425/",
      license: "public_domain",
      licenseUrl: "https://creativecommons.org/publicdomain/mark/1.0/",
    },
  ];

  const allEntries = [
    ...films.map((f, i) => ({
      slug: f.slug,
      name: f.name,
      year: f.year,
      tagline: f.tagline,
      synopsis: f.synopsis,
      genres: Array.isArray(f.genres) ? f.genres : ["Classics"],
      cast: Array.isArray(f.cast) ? f.cast : [],
      creator: f.creator || "Public Domain Archive",
      rating: f.rating || "NR",
      score: f.score || 85,
      durationMinutes: parseDurationMinutes(f.duration),
      image: f.image,
      featured: i < 12 || Boolean(f.featured),
      mp4Url: f.mp4Url,
      hlsUrl: null,
      sourceUrl: f.sourceUrl,
      license: f.license === "creative_commons" ? "cc_by_4_0" : "public_domain",
      licenseUrl:
        f.license === "creative_commons"
          ? "https://creativecommons.org/licenses/by/4.0/"
          : "https://creativecommons.org/publicdomain/mark/1.0/",
      licenseVersion: f.license === "creative_commons" ? "4.0" : "Public Domain",
    })),
    ...locFilms.map((f) => ({
      ...f,
      licenseVersion: "Public Domain",
    })),
  ];

  const pool = new Pool({
    connectionString,
    ssl: connectionString.includes("sslmode=require") ? { rejectUnauthorized: false } : false,
  });

  const client = await pool.connect();
  try {
    // Ensure genres exist
    const genreNames = new Set();
    for (const item of allEntries) {
      for (const g of item.genres) genreNames.add(String(g).trim());
    }
    for (const name of genreNames) {
      const slug = slugifyGenre(name);
      if (!slug) continue;
      await client.query(
        `INSERT INTO genres (name, slug) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING`,
        [name, slug],
      );
    }
    const genreRes = await client.query(`SELECT id, slug FROM genres`);
    const genreBySlug = new Map(genreRes.rows.map((r) => [r.slug, r.id]));

    let seededCount = 0;
    for (const item of allEntries) {
      const posterUrl = item.image
        ? `https://images.unsplash.com/${item.image}?auto=format&fit=crop&w=900&q=80`
        : null;
      const backdropUrl = item.image
        ? `https://images.unsplash.com/${item.image}?auto=format&fit=crop&w=1600&q=80`
        : null;
      const movieId = stableUuid(`pd:${item.slug}`);

      const mRes = await client.query(
        `
        INSERT INTO movies (
          id, slug, name, kind, synopsis, year, rating, score, duration_minutes,
          tagline, poster_url, backdrop_url, "cast", creator_attribution, featured,
          status, published_at, rights_holder, license_type, license_territory,
          source_url, rights_confirmed_at
        )
        VALUES (
          $1, $2, $3, 'movie'::title_kind, $4, $5, $6, $7, $8,
          $9, $10, $11, $12::jsonb, $13, $14,
          'published'::movie_status, now(), $13, $15::license_type, 'Worldwide',
          $16, now()
        )
        ON CONFLICT (slug) DO UPDATE SET
          name = EXCLUDED.name,
          synopsis = EXCLUDED.synopsis,
          year = EXCLUDED.year,
          tagline = COALESCE(movies.tagline, EXCLUDED.tagline),
          poster_url = COALESCE(movies.poster_url, EXCLUDED.poster_url),
          backdrop_url = COALESCE(movies.backdrop_url, EXCLUDED.backdrop_url),
          featured = EXCLUDED.featured OR movies.featured,
          status = 'published'::movie_status,
          published_at = COALESCE(movies.published_at, now()),
          updated_at = now()
        RETURNING id
        `,
        [
          movieId,
          item.slug,
          item.name,
          item.synopsis,
          item.year,
          item.rating,
          item.score,
          item.durationMinutes,
          item.tagline,
          posterUrl,
          backdropUrl,
          JSON.stringify(item.cast),
          item.creator,
          item.featured,
          item.license,
          item.sourceUrl,
        ],
      );
      const actualMovieId = mRes.rows[0].id;

      // Link genres
      for (const g of item.genres) {
        const gId = genreBySlug.get(slugifyGenre(g));
        if (gId) {
          await client.query(
            `INSERT INTO movie_genres (movie_id, genre_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [actualMovieId, gId],
          );
        }
      }

      // Ensure approved main_video media_rights record exists
      const assetUrl = item.mp4Url || item.hlsUrl;
      const existingRight = await client.query(
        `SELECT id FROM media_rights WHERE movie_id = $1 AND asset_kind = 'main_video' LIMIT 1`,
        [actualMovieId],
      );
      let rightId;
      if (existingRight.rows.length > 0) {
        rightId = existingRight.rows[0].id;
        await client.query(
          `UPDATE media_rights SET
             asset_url = $2,
             license_type = $3::license_type,
             license_version = $4,
             license_url = $5,
             source_url = $6,
             evidence_url = $6,
             uploader_attested = true,
             review_status = 'approved'::rights_review_status,
             reviewed_by = COALESCE(reviewed_by, 'system-restore'),
             reviewed_at = COALESCE(reviewed_at, now())
           WHERE id = $1`,
          [rightId, assetUrl, item.license, item.licenseVersion, item.licenseUrl, item.sourceUrl],
        );
      } else {
        const rightRes = await client.query(
          `INSERT INTO media_rights (
             movie_id, asset_kind, asset_label, asset_url, rights_holder, creator_attribution,
             license_type, license_version, license_url, usage_restrictions,
             source_url, evidence_url, evidence_notes, territory, uploader_attested,
             review_status, reviewed_by, reviewed_at
           ) VALUES (
             $1, 'main_video'::media_asset_kind, 'Main Feature (HTTPS Archive)', $2, $3, $3,
             $4::license_type, $5, $6, ARRAY[]::text[],
             $7, $7, 'Verified Public Domain / Creative Commons Archive.org direct MP4/HLS feature.',
             'Worldwide', true, 'approved'::rights_review_status, 'system-restore', now()
           )
           RETURNING id`,
          [actualMovieId, assetUrl, item.creator, item.license, item.licenseVersion, item.licenseUrl, item.sourceUrl],
        );
        rightId = rightRes.rows[0].id;
      }

      // Upsert ready video_assets row for instant direct HTTPS playback
      const existingVideo = await client.query(
        `SELECT id FROM video_assets WHERE movie_id = $1 LIMIT 1`,
        [actualMovieId],
      );
      if (existingVideo.rows.length > 0) {
        await client.query(
          `UPDATE video_assets SET
             media_right_id = $2,
             provider = 'manual'::video_provider,
             mp4_url = $3,
             hls_url = $4,
             status = 'ready'::video_status,
             signed_playback = false,
             updated_at = now()
           WHERE id = $1`,
          [existingVideo.rows[0].id, rightId, item.mp4Url || null, item.hlsUrl || null],
        );
      } else {
        await client.query(
          `INSERT INTO video_assets (
             movie_id, media_right_id, provider, mp4_url, hls_url, status, signed_playback, created_by
           ) VALUES (
             $1, $2, 'manual'::video_provider, $3, $4, 'ready'::video_status, false, 'system-restore'
           )`,
          [actualMovieId, rightId, item.mp4Url || null, item.hlsUrl || null],
        );
      }
      seededCount++;
    }

    const counts = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM movies WHERE status = 'published') AS published_movies,
         (SELECT COUNT(*)::int FROM video_assets WHERE status = 'ready') AS ready_direct_streams`,
    );
    console.log(`Seeded ${seededCount} instant-play Public Domain HTTPS films.`, counts.rows[0]);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Failed seeding public domain MP4s:", err);
  process.exit(1);
});
