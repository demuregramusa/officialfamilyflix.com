import { Router } from "express";
import { catalogService } from "../lib/catalog-service";

const router = Router();

function isKidsRequest(val: unknown): boolean {
  return val === true || val === "true" || val === "1";
}

// 1. All 44 Main Categories Summary with live title counts
router.get("/v1/categories", async (req, res) => {
  await catalogService.ensureLoaded();
  const kidsOnly = isKidsRequest(req.query.kids);
  const categories = catalogService.getCategorySummary(kidsOnly);
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  res.json({
    total: categories.length,
    categories,
  });
});

// 2. All 20 Subgenres Summary
router.get("/v1/subgenres", async (req, res) => {
  await catalogService.ensureLoaded();
  const kidsOnly = isKidsRequest(req.query.kids);
  const subgenres = catalogService.getSubgenreSummary(kidsOnly);
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  res.json({
    total: subgenres.length,
    subgenres,
  });
});

// 3. Dynamic Category Browsing (Movies, TV Shows, Subgenres, Year Range, Sorting)
router.get("/v1/categories/:slug", async (req, res) => {
  await catalogService.ensureLoaded();
  const { slug } = req.params;
  const kidsOnly = isKidsRequest(req.query.kids);
  const contentType = (req.query.contentType as "all" | "movies" | "series") || "all";
  const subgenre = req.query.subgenre as string | undefined;
  const yearMin = req.query.yearMin ? Number(req.query.yearMin) : undefined;
  const yearMax = req.query.yearMax ? Number(req.query.yearMax) : undefined;
  const sort = (req.query.sort as "popular" | "recent" | "score" | "title") || "popular";
  const page = req.query.page ? Number(req.query.page) : 1;
  const limit = req.query.limit ? Number(req.query.limit) : 40;

  const result = catalogService.getCategoryTitles(slug, {
    contentType,
    subgenre,
    yearMin,
    yearMax,
    sort,
    page,
    limit,
    kidsOnly,
  });

  if (!result.category) {
    res.status(404).json({ error: `Category '${slug}' not found.` });
    return;
  }

  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  res.json(result);
});

// 3b. Live Catalog Stats (Total, Movies, TV Series)
router.get("/v1/catalog/stats", async (req, res) => {
  await catalogService.ensureLoaded();
  const kidsOnly = isKidsRequest(req.query.kids);
  const all = catalogService.getAllTitles(kidsOnly);
  const movies = all.filter((t) => t.kind === "movie").length;
  const series = all.filter((t) => t.kind === "series").length;
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  res.json({ total: all.length, movies, series });
});

// 4. Homepage Curated Content Rows
router.get("/v1/home/curated-rows", async (req, res) => {
  await catalogService.ensureLoaded();
  const kidsOnly = isKidsRequest(req.query.kids);
  const rows = catalogService.getCuratedRows(kidsOnly);
  const collections = Object.entries(rows).map(([id, val]) => ({
    id,
    title: val.title,
    subtitle: val.subtitle,
    slug: val.slug,
    totalCount: val.totalCount,
    items: val.items,
  }));
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  res.json(collections);
});

// 5. Featured Hero Carousel (5-8 items with high-res backdrops)
router.get("/v1/home/featured-hero", async (req, res) => {
  await catalogService.ensureLoaded();
  const kidsOnly = isKidsRequest(req.query.kids);
  const heroTitles = catalogService.getFeaturedHeroTitles(kidsOnly);
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  res.json(heroTitles);
});

// 6. Returning-User Personalized Recommendations with Repeat Suppression
router.post("/v1/home/personalized", async (req, res) => {
  await catalogService.ensureLoaded();
  const {
    history = [],
    historySlugs = [],
    favoriteSlugs = [],
    likedSlugs = [],
    dislikedSlugs = [],
    preferredGenres = [],
    favoriteGenres = [],
    seen = [],
    limit = 20,
    kids = false,
  } = req.body || {};

  const kidsOnly = isKidsRequest(kids) || isKidsRequest(req.query.kids);
  const result = catalogService.getPersonalizedRecommendations({
    historySlugs: historySlugs.length > 0 ? historySlugs : history,
    favoriteSlugs,
    likedSlugs,
    dislikedSlugs: [...dislikedSlugs, ...seen],
    favoriteGenres: favoriteGenres.length > 0 ? favoriteGenres : preferredGenres,
    limit,
    kidsOnly,
  });

  res.json(result.recommended || []);
});

export default router;
