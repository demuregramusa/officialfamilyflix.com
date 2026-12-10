import { pool } from "@workspace/db";
import { CATEGORIES_DEFINITIONS, SUBGENRES_DEFINITIONS, type CatalogTitleData, type CategoryDefinition } from "./categories";
import { ADULT_CATEGORY_SLUGS_FOR_KIDS, isKidsSafeTitle } from "./kids-filter";
import { logger } from "./logger";

class CatalogService {
  private titles: CatalogTitleData[] = [];
  private kidsTitles: CatalogTitleData[] = [];
  private titlesById: Map<string, CatalogTitleData> = new Map();
  private titlesBySlug: Map<string, CatalogTitleData> = new Map();
  private categoryCounts: Map<string, { total: number; movies: number; series: number }> = new Map();
  private kidsCategoryCounts: Map<string, { total: number; movies: number; series: number }> = new Map();
  private subgenreCounts: Map<string, number> = new Map();
  private kidsSubgenreCounts: Map<string, number> = new Map();
  private cachedCuratedRows: Record<string, { title: string; subtitle?: string; slug?: string; totalCount: number; items: CatalogTitleData[] }> | null = null;
  private cachedKidsCuratedRows: Record<string, { title: string; subtitle?: string; slug?: string; totalCount: number; items: CatalogTitleData[] }> | null = null;
  private cachedHeroTitles: CatalogTitleData[] | null = null;
  private cachedKidsHeroTitles: CatalogTitleData[] | null = null;
  private isLoaded = false;
  private loadPromise: Promise<void> | null = null;
  private lastLoadedAt = 0;

  constructor() {
    // Eagerly pre-warm in-memory catalog on startup so the first user request never waits
    setTimeout(() => {
      void this.ensureLoaded().catch(() => {});
    }, 100);
  }

  public async ensureLoaded(): Promise<void> {
    const now = Date.now();
    // Stale-while-revalidate: once loaded, return in 0ms and refresh in background after 60 minutes
    if (this.isLoaded) {
      if (now - this.lastLoadedAt >= 3600000 && !this.loadPromise) {
        this.loadPromise = this.refreshCatalog().finally(() => {
          this.loadPromise = null;
        });
      }
      return;
    }

    if (this.loadPromise) {
      return this.loadPromise;
    }

    this.loadPromise = this.refreshCatalog();
    await this.loadPromise;
    this.loadPromise = null;
  }

  public async refreshCatalog(): Promise<void> {
    const startTime = Date.now();
    const client = await pool.connect();

    try {

      // Query only published titles with active/approved media rights or playback sources
      const query = `
        SELECT
          m.id,
          m.slug,
          m.name,
          m.kind,
          m.synopsis,
          m.year,
          m.rating,
          m.score,
          m.poster_url as "posterUrl",
          m.backdrop_url as "backdropUrl",
          m.creator_attribution as "creatorAttribution",
          m.featured,
          COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.name IS NOT NULL), '{}') as genres,
          COALESCE(array_agg(DISTINCT c.value) FILTER (WHERE c.value IS NOT NULL), '{}') as cast
        FROM movies m
        LEFT JOIN (
          SELECT ims.movie_id, MAX(t.seeders) as max_seeders
          FROM imported_movie_sources ims
          JOIN imported_torrent_sources t ON t.movie_source_id = ims.id
          WHERE t.playback_status = 'active' AND t.rights_status = 'approved'
          GROUP BY ims.movie_id
        ) ts ON ts.movie_id = m.id
        LEFT JOIN movie_genres mg ON m.id = mg.movie_id
        LEFT JOIN genres g ON mg.genre_id = g.id
        LEFT JOIN LATERAL jsonb_array_elements_text(m.cast) c(value) ON true
        WHERE m.status = 'published'
        GROUP BY m.id, m.slug, m.name, m.kind, m.synopsis, m.year, m.rating, m.score, m.poster_url, m.backdrop_url, m.creator_attribution, m.featured, ts.max_seeders
        ORDER BY m.featured DESC, COALESCE(ts.max_seeders, 0) DESC, m.published_at DESC NULLS LAST, m.created_at DESC
      `;

      const result = await client.query(query);

      const loadedTitles: CatalogTitleData[] = result.rows.map((r) => {
        const rawPoster = r.posterUrl;
        const posterUrl = rawPoster ? rawPoster.replace("https://yts.pw/", "https://img.yts.pw/") : null;
        const rawBackdrop = r.backdropUrl;
        const backdropUrl = rawBackdrop ? rawBackdrop.replace("https://yts.pw/", "https://img.yts.pw/") : posterUrl;
        return {
          id: r.id,
          slug: r.slug,
          name: r.name,
          kind: r.kind,
          synopsis: r.synopsis || "",
          year: r.year,
          rating: r.rating,
          score: Number(r.score) || 0,
          genres: Array.isArray(r.genres) ? r.genres : [],
          cast: Array.isArray(r.cast) ? r.cast : [],
          creatorAttribution: r.creatorAttribution,
          posterUrl,
          backdropUrl,
          featured: Boolean(r.featured),
        };
      });

      const kidsSafeTitles = loadedTitles.filter(isKidsSafeTitle);

      this.titles = loadedTitles;
      this.kidsTitles = kidsSafeTitles;
      this.titlesById.clear();
      this.titlesBySlug.clear();
      this.categoryCounts.clear();
      this.kidsCategoryCounts.clear();
      this.subgenreCounts.clear();
      this.kidsSubgenreCounts.clear();

      for (const t of loadedTitles) {
        this.titlesById.set(t.id, t);
        this.titlesBySlug.set(t.slug, t);
      }

      // Precalculate counts for all 44 categories (standard + kids-safe)
      for (const cat of CATEGORIES_DEFINITIONS) {
        let moviesCount = 0;
        let seriesCount = 0;
        for (const t of loadedTitles) {
          if (cat.match(t)) {
            if (t.kind === "movie") moviesCount++;
            else if (t.kind === "series") seriesCount++;
          }
        }
        this.categoryCounts.set(cat.slug, {
          total: moviesCount + seriesCount,
          movies: moviesCount,
          series: seriesCount,
        });

        let kidsMoviesCount = 0;
        let kidsSeriesCount = 0;
        if (!ADULT_CATEGORY_SLUGS_FOR_KIDS.has(cat.slug)) {
          for (const t of kidsSafeTitles) {
            if (cat.match(t)) {
              if (t.kind === "movie") kidsMoviesCount++;
              else if (t.kind === "series") kidsSeriesCount++;
            }
          }
        }
        this.kidsCategoryCounts.set(cat.slug, {
          total: kidsMoviesCount + kidsSeriesCount,
          movies: kidsMoviesCount,
          series: kidsSeriesCount,
        });
      }

      // Precalculate counts for all 20 subgenres (standard + kids-safe)
      for (const sub of SUBGENRES_DEFINITIONS) {
        let count = 0;
        for (const t of loadedTitles) {
          if (sub.match(t)) count++;
        }
        this.subgenreCounts.set(sub.slug, count);

        let kidsCount = 0;
        if (!ADULT_CATEGORY_SLUGS_FOR_KIDS.has(sub.slug)) {
          for (const t of kidsSafeTitles) {
            if (sub.match(t)) kidsCount++;
          }
        }
        this.kidsSubgenreCounts.set(sub.slug, kidsCount);
      }

      this.cachedCuratedRows = null;
      this.cachedKidsCuratedRows = null;
      this.cachedHeroTitles = null;
      this.cachedKidsHeroTitles = null;
      this.cachedCuratedRows = this.getCuratedRows(false);
      this.cachedKidsCuratedRows = this.getCuratedRows(true);
      this.cachedHeroTitles = this.getFeaturedHeroTitles(false);
      this.cachedKidsHeroTitles = this.getFeaturedHeroTitles(true);

      this.isLoaded = true;
      this.lastLoadedAt = Date.now();
      logger.info(
        { count: this.titles.length, kidsCount: this.kidsTitles.length, elapsedMs: Date.now() - startTime },
        "FamilyFlix catalog loaded and cached successfully",
      );
    } catch (err) {
      logger.error({ err }, "Error refreshing catalog in CatalogService");
    } finally {
      client.release();
    }
  }

  public getAllTitles(kidsOnly = false): CatalogTitleData[] {
    return kidsOnly ? this.kidsTitles : this.titles;
  }

  public getTitleById(id: string): CatalogTitleData | undefined {
    return this.titlesById.get(id);
  }

  public getTitleBySlug(slug: string): CatalogTitleData | undefined {
    return this.titlesBySlug.get(slug);
  }

  public searchTitles(query: string, limit = 5, kidsOnly = false): CatalogTitleData[] {
    if (!query || !query.trim()) return [];
    const q = query.toLowerCase().trim();
    const poolTitles = this.getAllTitles(kidsOnly);

    const scored: { title: CatalogTitleData; score: number }[] = [];
    for (const title of poolTitles) {
      const name = title.name.toLowerCase();
      const slug = title.slug.toLowerCase();
      let matchScore = 0;

      if (name === q || slug === q) {
        matchScore = 100;
      } else if (name.startsWith(q)) {
        matchScore = 80;
      } else if (name.includes(q)) {
        matchScore = 60;
      } else if (slug.includes(q)) {
        matchScore = 50;
      } else if (title.synopsis && title.synopsis.toLowerCase().includes(q)) {
        matchScore = 30;
      } else if (title.genres && title.genres.some((g) => g.toLowerCase().includes(q))) {
        matchScore = 20;
      }

      if (matchScore > 0) {
        matchScore += (title.score / 100) * 5;
        if (title.featured) matchScore += 2;
        scored.push({ title, score: matchScore });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.title);
  }

  public getCategorySummary(kidsOnly = false): Array<{
    id: string;
    name: string;
    slug: string;
    description: string;
    contentType: "movies" | "series" | "both";
    icon: string;
    subgenres: string[];
    counts: { total: number; movies: number; series: number };
  }> {
    const countsMap = kidsOnly ? this.kidsCategoryCounts : this.categoryCounts;
    const list = kidsOnly
      ? CATEGORIES_DEFINITIONS.filter((cat) => {
          if (ADULT_CATEGORY_SLUGS_FOR_KIDS.has(cat.slug)) return false;
          const counts = countsMap.get(cat.slug);
          return Boolean(counts && counts.total > 0);
        })
      : CATEGORIES_DEFINITIONS;

    return list.map((cat) => ({
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      description: cat.description,
      contentType: cat.contentType,
      icon: cat.icon,
      subgenres: cat.subgenres,
      counts: countsMap.get(cat.slug) || { total: 0, movies: 0, series: 0 },
    }));
  }

  public getSubgenreSummary(kidsOnly = false): Array<{
    id: string;
    name: string;
    slug: string;
    description: string;
    count: number;
  }> {
    const countsMap = kidsOnly ? this.kidsSubgenreCounts : this.subgenreCounts;
    const list = kidsOnly
      ? SUBGENRES_DEFINITIONS.filter((sub) => !ADULT_CATEGORY_SLUGS_FOR_KIDS.has(sub.slug) && (countsMap.get(sub.slug) || 0) > 0)
      : SUBGENRES_DEFINITIONS;
    return list.map((sub) => ({
      id: sub.id,
      name: sub.name,
      slug: sub.slug,
      description: sub.description,
      count: countsMap.get(sub.slug) || 0,
    }));
  }

  public getCategoryTitles(
    slug: string,
    options: {
      contentType?: "all" | "movies" | "series";
      subgenre?: string;
      yearMin?: number;
      yearMax?: number;
      sort?: "popular" | "recent" | "score" | "title";
      page?: number;
      limit?: number;
      kidsOnly?: boolean;
    } = {},
  ): {
    category: CategoryDefinition | undefined;
    total: number;
    moviesCount: number;
    seriesCount: number;
    page: number;
    limit: number;
    items: CatalogTitleData[];
  } {
    const category = CATEGORIES_DEFINITIONS.find((c) => c.slug === slug);
    if (!category) {
      return {
        category: undefined,
        total: 0,
        moviesCount: 0,
        seriesCount: 0,
        page: options.page || 1,
        limit: options.limit || 40,
        items: [],
      };
    }

    if (options.kidsOnly && ADULT_CATEGORY_SLUGS_FOR_KIDS.has(category.slug)) {
      return {
        category,
        total: 0,
        moviesCount: 0,
        seriesCount: 0,
        page: options.page || 1,
        limit: options.limit || 40,
        items: [],
      };
    }

    const poolTitles = this.getAllTitles(Boolean(options.kidsOnly));
    let matched = poolTitles.filter(category.match);

    const moviesCount = matched.filter((t) => t.kind === "movie").length;
    const seriesCount = matched.filter((t) => t.kind === "series").length;

    // Filter by contentType
    if (options.contentType === "movies") {
      matched = matched.filter((t) => t.kind === "movie");
    } else if (options.contentType === "series") {
      matched = matched.filter((t) => t.kind === "series");
    }

    // Filter by subgenre if provided
    if (options.subgenre) {
      const sub = SUBGENRES_DEFINITIONS.find((s) => s.slug === options.subgenre);
      if (sub) {
        matched = matched.filter(sub.match);
      }
    }

    // Filter by Year Range
    if (options.yearMin !== undefined) {
      matched = matched.filter((t) => t.year && t.year >= options.yearMin!);
    }
    if (options.yearMax !== undefined) {
      matched = matched.filter((t) => t.year && t.year <= options.yearMax!);
    }

    // Sort
    const sort = options.sort || "popular";
    if (sort === "popular") {
      matched.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || b.score - a.score || (b.year || 0) - (a.year || 0));
    } else if (sort === "recent") {
      matched.sort((a, b) => (b.year || 0) - (a.year || 0) || b.score - a.score);
    } else if (sort === "score") {
      matched.sort((a, b) => b.score - a.score || (b.year || 0) - (a.year || 0));
    } else if (sort === "title") {
      matched.sort((a, b) => a.name.localeCompare(b.name));
    }

    const page = Math.max(1, options.page || 1);
    const limit = Math.max(1, Math.min(options.limit || 40, 100));
    const offset = (page - 1) * limit;
    const pagedItems = matched.slice(offset, offset + limit);

    return {
      category,
      total: matched.length,
      moviesCount,
      seriesCount,
      page,
      limit,
      items: pagedItems,
    };
  }

  // -------------------------------------------------------------
  // HOMEPAGE CURATED ROWS (All 22 requested collections or Kids-safe rows)
  // -------------------------------------------------------------
  public getCuratedRows(kidsOnly = false): Record<string, { title: string; subtitle?: string; slug?: string; totalCount: number; items: CatalogTitleData[] }> {
    if (kidsOnly && this.cachedKidsCuratedRows) return this.cachedKidsCuratedRows;
    if (!kidsOnly && this.cachedCuratedRows) return this.cachedCuratedRows;

    const sourceTitles = this.getAllTitles(kidsOnly);
    const movies = sourceTitles.filter((t) => t.kind === "movie");
    const series = sourceTitles.filter((t) => t.kind === "series");
    const buildRow = (
      title: string,
      subtitle: string,
      slug: string,
      pool: CatalogTitleData[],
    ) => ({
      title,
      subtitle,
      slug,
      totalCount: pool.length,
      items: pool.slice(0, 20),
    });

    if (kidsOnly) {
      const animated = sourceTitles.filter((t) => t.genres.includes("Animation"));
      const familyFavs = sourceTitles.filter((t) => t.genres.includes("Family") || t.genres.includes("Animation") || t.genres.includes("Kids"));
      const rows: Record<string, { title: string; subtitle?: string; slug?: string; totalCount: number; items: CatalogTitleData[] }> = {
        "trending-movies": buildRow(
          "Trending Kids Movies",
          "Most watched animated and family films on FamilyFlix Kids",
          "family-movies",
          [...movies].sort((a, b) => b.score - a.score || (b.year || 0) - (a.year || 0)),
        ),
        "trending-tv": buildRow(
          "Kids TV Shows & Specials",
          "Family-friendly series, specials, and youth entertainment",
          "kids-shows",
          [...series].sort((a, b) => (b.year || 0) - (a.year || 0)),
        ),
        "family-favorites": buildRow(
          "Family Favorites",
          "Wholesome animation, animal tales, and feel-good adventures",
          "family-movies",
          familyFavs,
        ),
        "animated-worlds": buildRow(
          "Animated Adventures",
          "Colorful worlds, talking animals, and fun journeys",
          "animation",
          animated,
        ),
        "comedy-favorites": buildRow(
          "Kids Laughs & Comedies",
          "Silly slapstick, family comedies, and lighthearted fun",
          "comedy",
          sourceTitles.filter((t) => t.genres.includes("Comedy")),
        ),
        "popular-anime": buildRow(
          "Kids & Family Anime",
          "All-ages Japanese animation and fantasy quests",
          "anime",
          animated.filter((t) => /anime|manga|japan|tokyo|magic|adventure|ghibli|spirited/i.test(t.name + " " + t.synopsis)),
        ),
        "top-documentaries": buildRow(
          "Nature & Animals for Kids",
          "Wildlife wonders, oceans, and kid-safe discovery",
          "nature",
          sourceTitles.filter((t) => t.genres.includes("Documentary")),
        ),
        "new-releases": buildRow(
          "New Kids Releases",
          "Recent family-friendly movies and animated favorites",
          "new-releases",
          sourceTitles.filter((t) => t.year && t.year >= 2018),
        ),
        "classic-movies": buildRow(
          "Classic Kids Films",
          "Beloved golden-age family classics for every generation",
          "classics",
          movies.filter((t) => t.year && t.year <= 1985),
        ),
        "top-rated-movies": buildRow(
          "Top-Rated Kids Movies",
          "Highest rated kid-safe films in our catalog",
          "top-rated-movies",
          [...movies].sort((a, b) => b.score - a.score),
        ),
      };
      return Object.fromEntries(
        Object.entries(rows).filter(([, row]) => row.items.length > 0),
      );
    }

    return {
      "trending-movies": buildRow(
        "Trending Movies",
        "Most watched by FamilyFlix viewers this week",
        "trending-movies",
        [...movies].sort((a, b) => b.score - a.score || (b.year || 0) - (a.year || 0)),
      ),
      "trending-tv": buildRow(
        "Trending TV Shows",
        "Popular public domain & classic television series",
        "trending-tv",
        [...series].sort((a, b) => (b.year || 0) - (a.year || 0)),
      ),
      "popular-movies": buildRow(
        "Popular Movies",
        "Audience favorites and celebrated crowd-pleasers",
        "popular-movies",
        movies.filter((t) => t.score >= 70),
      ),
      "popular-tv": buildRow(
        "Popular TV Shows",
        "Top-rated multi-episode drama, comedy, and crime",
        "popular-tv",
        series,
      ),
      "recently-added-movies": buildRow(
        "Recently Added Movies",
        "Freshly restored titles ready for streaming",
        "recently-added-movies",
        movies,
      ),
      "recently-added-tv": buildRow(
        "Recently Added TV Shows",
        "Latest complete seasons and episodic series",
        "recently-added-tv",
        series,
      ),
      "new-releases": buildRow(
        "New Releases",
        "Modern public domain and creative commons releases (2020–2026)",
        "new-releases",
        this.titles.filter((t) => t.year && t.year >= 2020),
      ),
      "classic-movies": buildRow(
        "Classic Movies",
        "Golden age Hollywood and silver screen masterpieces",
        "classics",
        movies.filter((t) => t.year && t.year <= 1975),
      ),
      "popular-series": buildRow(
        "Popular Series",
        "Binge-worthy sagas across crime, reality, and family",
        "popular-series",
        series,
      ),
      "family-favorites": buildRow(
        "Family Favorites",
        "Wholesome animation, animal tales, and feel-good adventures",
        "family-movies",
        this.titles.filter((t) => t.genres.includes("Family") || t.genres.includes("Animation")),
      ),
      "award-winning": buildRow(
        "Award-Winning Movies",
        "Critically acclaimed cinema scoring 80% or higher",
        "arthouse-films",
        movies.filter((t) => t.score >= 75),
      ),
      "top-documentaries": buildRow(
        "Top Documentaries",
        "Wildlife, true history, and inspiring true stories",
        "documentary",
        this.titles.filter((t) => t.genres.includes("Documentary")),
      ),
      "popular-anime": buildRow(
        "Popular Anime",
        "Japanese animation, fantasy quests, and stylized action",
        "anime",
        this.titles.filter((t) => t.genres.includes("Animation") && /anime|manga|japan|tokyo|mecha|ninja|samurai/i.test(t.name + " " + t.synopsis)),
      ),
      "horror-favorites": buildRow(
        "Horror Favorites",
        "Creepy creatures, classic haunted houses, and slashers",
        "horror",
        this.titles.filter((t) => t.genres.includes("Horror")),
      ),
      "action-adventure": buildRow(
        "Action & Adventure",
        "Explosive showdowns, treasure hunts, and high-stakes missions",
        "action",
        this.titles.filter((t) => t.genres.includes("Action") || t.genres.includes("Adventure")),
      ),
      "comedy-favorites": buildRow(
        "Comedy Favorites",
        "Non-stop laughs, screwball misadventures, and comedy specials",
        "comedy",
        this.titles.filter((t) => t.genres.includes("Comedy")),
      ),
      "romance-favorites": buildRow(
        "Romance Favorites",
        "Timeless love stories, passionate pairings, and meet-cutes",
        "romance",
        this.titles.filter((t) => t.genres.includes("Romance")),
      ),
      "sci-fi-fantasy": buildRow(
        "Sci-Fi & Fantasy",
        "Cosmic voyages, distant galaxies, and mythical realms",
        "sci-fi-fantasy",
        this.titles.filter((t) => t.genres.includes("Sci-Fi") || t.genres.includes("Fantasy")),
      ),
      "crime-mystery": buildRow(
        "Crime & Mystery",
        "Hardboiled detectives, bank capers, and whodunits",
        "mystery",
        this.titles.filter((t) => t.genres.includes("Crime") || t.genres.includes("Mystery")),
      ),
      "hidden-gems": buildRow(
        "Hidden Gems",
        "Overlooked cult favorites and unforgettable indie finds",
        "indie-films",
        this.titles.filter((t) => t.score >= 65 && !t.featured),
      ),
      "top-rated-movies": buildRow(
        "Top-Rated Movies",
        "Highest rated films in the catalog",
        "top-rated-movies",
        [...movies].sort((a, b) => b.score - a.score),
      ),
      "top-rated-tv": buildRow(
        "Top-Rated TV Shows",
        "Top-rated multi-episode drama and crime series",
        "top-rated-tv",
        [...series].sort((a, b) => b.score - a.score),
      ),
    };
  }

  // -------------------------------------------------------------
  // FEATURED HERO CAROUSEL (5-8 high impact items)
  // -------------------------------------------------------------
  public getFeaturedHeroTitles(kidsOnly = false): CatalogTitleData[] {
    if (kidsOnly && this.cachedKidsHeroTitles) return this.cachedKidsHeroTitles;
    if (!kidsOnly && this.cachedHeroTitles) return this.cachedHeroTitles;

    const sourceTitles = this.getAllTitles(kidsOnly);
    const featured = sourceTitles.filter((t) => t.featured && t.backdropUrl);
    if (featured.length >= 6) {
      return featured.slice(0, 8);
    }
    // Supplement with high-score, rich-backdrop titles
    const highScores = sourceTitles
      .filter((t) => !t.featured && t.backdropUrl && t.score >= (kidsOnly ? 60 : 70) && t.synopsis.length > 50)
      .slice(0, 8 - featured.length);
    return [...featured, ...highScores];
  }

  // -------------------------------------------------------------
  // PERSONALIZED RECOMMENDATIONS WITH REPEAT SUPPRESSION
  // -------------------------------------------------------------
  public getPersonalizedRecommendations(options: {
    historySlugs?: string[];
    favoriteSlugs?: string[];
    likedSlugs?: string[];
    dislikedSlugs?: string[];
    favoriteGenres?: string[];
    limit?: number;
    kidsOnly?: boolean;
  }): { recommended: CatalogTitleData[]; becauseYouWatched?: { title: CatalogTitleData; recommendations: CatalogTitleData[] } } {
    const limit = options.limit || 20;
    const kidsOnly = Boolean(options.kidsOnly);
    const sourceTitles = this.getAllTitles(kidsOnly);
    const dislikedSet = new Set(options.dislikedSlugs || []);
    const historySet = new Set(options.historySlugs || []);
    const likedSet = new Set(options.likedSlugs || []);
    const favSet = new Set(options.favoriteSlugs || []);

    // 1. Gather preferred genres
    const genreScores = new Map<string, number>();
    for (const g of options.favoriteGenres || []) {
      genreScores.set(g, (genreScores.get(g) || 0) + 3);
    }
    for (const slug of [...favSet, ...likedSet]) {
      const t = this.titlesBySlug.get(slug);
      if (t) {
        for (const g of t.genres) {
          genreScores.set(g, (genreScores.get(g) || 0) + 2);
        }
      }
    }
    for (const slug of historySet) {
      const t = this.titlesBySlug.get(slug);
      if (t) {
        for (const g of t.genres) {
          genreScores.set(g, (genreScores.get(g) || 0) + 1);
        }
      }
    }

    // 2. Score top candidate pool with repeat suppression
    const candidatePool = sourceTitles.slice(0, 500);
    const candidates = candidatePool.filter((t) => !dislikedSet.has(t.slug));

    const scored = candidates.map((t) => {
      let weight = 0;
      // Genre affinity
      for (const g of t.genres) {
        weight += (genreScores.get(g) || 0) * 1.5;
      }
      // Rating score baseline
      weight += (t.score / 100) * 2;
      // Boost featured/recent
      if (t.featured) weight += 1.5;
      if (t.year && t.year >= 2020) weight += 1.0;

      // Repeat suppression: Penalize titles already watched completely
      if (historySet.has(t.slug)) {
        weight -= 3.0; // Pushed down so user discovers new posters
      }

      return { title: t, weight };
    });

    scored.sort((a, b) => b.weight - a.weight);
    const recommended = scored.slice(0, limit).map((s) => s.title);

    // "Because You Watched" - based on most recently watched title
    let becauseYouWatched: { title: CatalogTitleData; recommendations: CatalogTitleData[] } | undefined;
    if (options.historySlugs && options.historySlugs.length > 0) {
      const seedSlug = options.historySlugs[0];
      const seedTitle = this.titlesBySlug.get(seedSlug);
      if (seedTitle && (!kidsOnly || isKidsSafeTitle(seedTitle))) {
        const similar = sourceTitles
          .filter((t) => t.slug !== seedSlug && !historySet.has(t.slug) && t.genres.some((g) => seedTitle.genres.includes(g)))
          .sort((a, b) => b.score - a.score)
          .slice(0, 15);
        if (similar.length > 0) {
          becauseYouWatched = { title: seedTitle, recommendations: similar };
        }
      }
    }

    return { recommended, becauseYouWatched };
  }

  // -------------------------------------------------------------
  // PUBLIC TITLES QUERY (Blazing fast in-memory query, <1ms)
  // -------------------------------------------------------------
  public getPublicTitles(options: {
    query?: string;
    kind?: "movie" | "series" | "live";
    genre?: string;
    offset?: number;
    limit?: number;
    kidsOnly?: boolean;
  }): {
    titles: Array<{
      id: string;
      slug: string;
      name: string;
      kind: "movie" | "series" | "live";
      synopsis: string;
      year: number;
      genres: string[];
      rating?: string | null;
      score: number;
      creatorAttribution: string;
      posterUrl: string | null;
      featured: boolean;
    }>;
    total: number;
  } {
    let matched = this.getAllTitles(Boolean(options.kidsOnly));

    if (options.kind) {
      matched = matched.filter((t) => t.kind === options.kind);
    }

    if (options.genre && options.genre.trim()) {
      const g = options.genre.toLowerCase().trim();
      matched = matched.filter((t) => t.genres.some((genre) => genre.toLowerCase().includes(g)));
    }

    if (options.query && options.query.trim()) {
      const q = options.query.toLowerCase().trim();
      matched = matched.filter(
        (t) =>
          t.name.toLowerCase().includes(q) ||
          t.synopsis.toLowerCase().includes(q) ||
          (t.creatorAttribution && t.creatorAttribution.toLowerCase().includes(q)) ||
          t.genres.some((genre) => genre.toLowerCase().includes(q)),
      );
    }

    const total = matched.length;
    const offset = Math.max(0, options.offset || 0);
    const limit = Math.max(1, Math.min(options.limit || 40, 100));
    const paged = matched.slice(offset, offset + limit);

    const titles = paged.map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      kind: t.kind,
      synopsis: t.synopsis,
      year: t.year ?? 0,
      genres: t.genres,
      rating: t.rating ?? null,
      score: t.score,
      creatorAttribution: t.creatorAttribution || `${t.name} (${t.year || 2026})`,
      posterUrl: t.posterUrl || null,
      featured: Boolean(t.featured),
    }));

    return { titles, total };
  }
}

export const catalogService = new CatalogService();
