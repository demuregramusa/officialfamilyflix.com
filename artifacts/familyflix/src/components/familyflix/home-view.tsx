import { useState, useEffect } from "react";
import { Link } from "wouter";
import { HeroCarousel } from "./hero-carousel";
import { CuratedRow } from "./curated-row";
import { ContinueWatchingRow } from "./continue-watching-row";
import { ShieldCheck, Clapperboard, Sparkles, Film, Tv } from "lucide-react";
import { useProfile } from "@/lib/profile-context";
import { isKidsSafeTitle } from "@/lib/kids-filter";

interface CuratedCollection {
  id: string;
  title: string;
  subtitle: string;
  badge?: string;
  slug?: string;
  totalCount?: number;
  items: any[];
}

const cachedHomeCollections: Record<string, CuratedCollection[]> = {};
const cachedHomePersonalized: Record<string, any[]> = {};

export function HomeView() {
  const { isKidsMode } = useProfile();
  const cacheKey = isKidsMode ? "kids" : "standard";
  const [collections, setCollections] = useState<CuratedCollection[]>(() => cachedHomeCollections[cacheKey] || []);
  const [personalizedItems, setPersonalizedItems] = useState<any[]>(() => cachedHomePersonalized[cacheKey] || []);
  const [catalogStats, setCatalogStats] = useState<{ total: number; movies: number; series: number } | null>(null);
  const [loading, setLoading] = useState(() => !cachedHomeCollections[cacheKey]?.length);

  useEffect(() => {
    let isMounted = true;
    const hasCached = Boolean(cachedHomeCollections[cacheKey]?.length);
    if (hasCached) {
      setCollections(cachedHomeCollections[cacheKey]);
      setPersonalizedItems(cachedHomePersonalized[cacheKey] || []);
      setLoading(false);
    }

    async function loadHomeContent() {
      try {
        if (!hasCached) setLoading(true);
        const kidsQs = isKidsMode ? "?kids=true" : "";
        const rowsPromise = fetch(`/api/v1/home/curated-rows${kidsQs}`).then((r) =>
          r.ok ? r.json() : []
        );
        const statsPromise = fetch(`/api/v1/catalog/stats${kidsQs}`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);

        // Load personalized recommendations with repeat suppression
        const watchedHistory = JSON.parse(
          localStorage.getItem("familyflix_watch_progress") || "{}"
        );
        const watchedSlugs = Object.keys(watchedHistory);
        const seenSlugs = JSON.parse(
          sessionStorage.getItem("familyflix_seen_titles") || "[]"
        );

        const recPromise = fetch("/api/v1/home/personalized", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            history: watchedSlugs,
            seen: seenSlugs,
            preferredGenres: isKidsMode ? ["Animation", "Family"] : [],
            limit: 16,
            kids: isKidsMode,
          }),
        }).then((r) => (r.ok ? r.json() : []));

        const [rowsData, recData, statsData] = await Promise.all([rowsPromise, recPromise, statsPromise]);

        const rawRows = Array.isArray(rowsData) ? rowsData : [];
        const safeRows = isKidsMode
          ? rawRows
              .map((col: CuratedCollection) => ({
                ...col,
                items: (col.items || []).filter(isKidsSafeTitle),
              }))
              .filter((col: CuratedCollection) => col.items.length > 0)
          : rawRows;
        const rawRecs = Array.isArray(recData) ? recData : [];
        const safeRecs = isKidsMode ? rawRecs.filter(isKidsSafeTitle) : rawRecs;

        if (safeRows.length > 0) {
          cachedHomeCollections[cacheKey] = safeRows;
        }
        if (safeRecs.length > 0) {
          cachedHomePersonalized[cacheKey] = safeRecs;
        }

        if (isMounted) {
          setCollections(safeRows);
          setPersonalizedItems(safeRecs);
          if (statsData && typeof statsData.total === "number") {
            setCatalogStats(statsData);
          }

          // Update seen titles in session storage for repeat suppression
          const allNewSlugs = [
            ...safeRecs.map((t: any) => t.slug),
            ...safeRows.flatMap((r: any) => (r.items || []).slice(0, 3).map((t: any) => t.slug)),
          ];
          const combinedSeen = Array.from(new Set([...seenSlugs, ...allNewSlugs])).slice(0, 200);
          sessionStorage.setItem("familyflix_seen_titles", JSON.stringify(combinedSeen));
        }
      } catch (err) {
        console.error("Failed to load curated home rows:", err);
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadHomeContent();

    return () => {
      isMounted = false;
    };
  }, [isKidsMode, cacheKey]);

  return (
    <div className="min-h-screen bg-[#0c1014] text-[#f5f5f5]">
      {/* 1. Tubi-Inspired Hero Carousel (5-8 rotating picks) */}
      <HeroCarousel kidsOnly={isKidsMode} />

      {/* Live Catalog Strip */}
      {catalogStats && catalogStats.total > 0 && (
        <div className="mx-auto w-full max-w-[1600px] px-4 pt-5 sm:px-6 md:px-8 xl:px-12">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center gap-3 text-white/80">
              <span className="inline-flex items-center gap-1.5 font-extrabold text-white">
                <Sparkles size={14} className="text-purple-400" />
                {catalogStats.total.toLocaleString()} Restored Catalog Titles
              </span>
              <span className="text-white/30">•</span>
              <Link href="/movies" className="inline-flex items-center gap-1.5 font-semibold text-cyan-300 hover:underline">
                <Film size={13} /> {catalogStats.movies.toLocaleString()} Movies
              </Link>
              <span className="text-white/30">•</span>
              <Link href="/tv-shows" className="inline-flex items-center gap-1.5 font-semibold text-purple-300 hover:underline">
                <Tv size={13} /> {catalogStats.series.toLocaleString()} TV Series
              </Link>
            </div>
            <Link href="/categories" className="font-bold text-white/70 hover:text-white transition">
              Browse All 44 Categories →
            </Link>
          </div>
        </div>
      )}

      {/* 2. Continue Watching Row */}
      <div className="relative z-10 mt-6 sm:mt-8">
        <ContinueWatchingRow />
      </div>

      {/* 3. Personalized Recommendation Engine (Returning User Experience) */}
      {personalizedItems.length > 0 && (
        <div className="relative z-10 mt-6 md:mt-8">
          <CuratedRow
            title="Recommended For You"
            subtitle="Tailored to your watch patterns and genre preferences"
            badge="AI MATCH"
            items={personalizedItems}
            seeAllHref="/movies"
          />
        </div>
      )}

      {/* 4. Curated Homepage Collections (22 Rows) */}
      <div className="relative z-10 mt-6 space-y-8 pb-12 md:mt-8 md:space-y-10">
        {loading ? (
          <div className="mx-auto w-full max-w-[1600px] px-4 sm:px-6 md:px-8 xl:px-12 py-12">
            <div className="flex items-center justify-center gap-3 text-white/50 text-sm font-semibold">
              <Sparkles size={18} className="animate-spin text-purple-400" />
              <span>Loading FamilyFlix collections...</span>
            </div>
          </div>
        ) : collections.length > 0 ? (
          collections.map((col) => (
            <CuratedRow
              key={col.id}
              title={col.title}
              subtitle={col.subtitle}
              badge={col.badge}
              totalCount={col.totalCount}
              items={col.items}
              seeAllHref={
                col.id.includes("tv") || col.id.includes("series")
                  ? "/tv-shows"
                  : col.slug && !["trending-movies", "popular-movies", "recently-added-movies", "new-releases", "top-rated-movies"].includes(col.slug)
                    ? `/category/${col.slug}`
                    : "/movies"
              }
            />
          ))
        ) : (
          <div className="mx-auto w-full max-w-[1600px] px-4 sm:px-6 md:px-8 xl:px-12 py-8 text-center text-white/40">
            <Clapperboard size={32} className="mx-auto mb-2 text-white/20" />
            <p>Curated rows are loading from the media catalog.</p>
          </div>
        )}

        {/* Free with Ads & Copyright Transparency Notice */}
        <div className="mx-auto w-full max-w-[1600px] px-4 sm:px-6 md:px-8 xl:px-12 pt-4">
          <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-[#12161b]/80 p-4 text-xs text-white/70 backdrop-blur-sm">
            <ShieldCheck size={20} className="shrink-0 text-emerald-400" />
            <span>
              <strong className="text-white">100% Free with Ads.</strong> FamilyFlix By DemureGram
              streams verified titles under Creative Commons and public domain terms. No credit card or subscription required.
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
