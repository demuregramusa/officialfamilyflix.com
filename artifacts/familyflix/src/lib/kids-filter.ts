export interface KidsFilterCandidate {
  kind?: string | null;
  type?: string | null;
  name?: string | null;
  rating?: string | null;
  synopsis?: string | null;
  genres?: string[] | null;
}

const BLOCKED_RATING_REGEX =
  /^(R|R-?\d+|NC-?1[67]|TV-MA|TV-?14|PG-?1[3-9]|M|MA\s*1[3-9]\+?|1[3-9]\+?|21\+?|X|X18\+?|XXX|AO|ADULT|UNRATED|NOT RATED|NR|\(BANNED\)|BANNED|REJECTED|M\/1[2-9]|B15|C1[68]|VM1[468]|A-?18|YETİŞKİN)$/i;

const EXPLICIT_KIDS_RATINGS = new Set([
  "G",
  "TV-G",
  "TV-Y",
  "TV-Y7",
  "TV-Y7-FV",
  "0+",
  "6+",
  "7+",
  "AL",
  "AL/TOUS",
  "ALL AGES",
]);

const BLOCKED_GENRES = new Set([
  "horror",
  "crime",
  "thriller",
  "war",
  "film-noir",
  "adult",
  "erotic",
  "porn",
  "nsfw",
]);

const MATURE_TEXT_REGEX =
  /\b(porn|erotic|xxx|nudity|stripper|brothel|prostitut|serial killer|slasher|gore|dismember|decapitat|rape|incest|meth|cocaine|heroin|cartel|murder|bloodbath|hentai|nsfw|18\+|adults only|suicide|torture|politician|presidential campaign|tuition|student debt|howard stern)\b/i;

const KID_FRIENDLY_SIGNAL_REGEX =
  /\b(disney|pixar|dreamworks|illumination|nickelodeon|cartoon|kids|children|animal|wildlife|nature|princess|toy|lego|fairy|magic|adventure|musical|olympic|hannah montana|bheem|bluey|sesame|muppet|pokemon|studio ghibli)\b/i;

export const ADULT_CATEGORY_SLUGS_FOR_KIDS = new Set([
  "adult-animation",
  "adult-comedy",
  "horror",
  "crime",
  "thriller",
  "true-crime",
  "psychological-thrillers",
  "supernatural-horror",
  "war",
  "western",
  "film-noir",
  "romance",
  "arthouse-films",
  "mystery",
  "action",
]);

export const KIDS_SAFE_GENRES = [
  "Animation",
  "Family",
  "Kids",
  "Adventure",
  "Comedy",
  "Fantasy",
  "Music",
  "Musical",
];

export function isKidsSafeTitle(title: KidsFilterCandidate): boolean {
  const rating = (title.rating || "").trim().toUpperCase();
  if (rating && BLOCKED_RATING_REGEX.test(rating)) {
    return false;
  }

  const genres = Array.isArray(title.genres)
    ? title.genres.map((g) => g.trim()).filter(Boolean)
    : [];
  const lowerGenres = new Set(genres.map((g) => g.toLowerCase()));

  for (const blocked of BLOCKED_GENRES) {
    if (lowerGenres.has(blocked)) {
      return false;
    }
  }

  const combinedText = `${title.name || ""} ${title.synopsis || ""}`;
  if (MATURE_TEXT_REGEX.test(combinedText)) {
    return false;
  }

  const hasKidGenre =
    lowerGenres.has("family") ||
    lowerGenres.has("animation") ||
    lowerGenres.has("kids") ||
    lowerGenres.has("children");

  const hasExplicitKidRating = EXPLICIT_KIDS_RATINGS.has(rating);

  if (!hasKidGenre && !hasExplicitKidRating) {
    return false;
  }

  const hasSeriousDocTag =
    lowerGenres.has("documentary") ||
    lowerGenres.has("biography") ||
    lowerGenres.has("history") ||
    lowerGenres.has("news") ||
    lowerGenres.has("talk-show");

  if (hasSeriousDocTag) {
    const isAnimatedOrChildren =
      lowerGenres.has("animation") ||
      lowerGenres.has("kids") ||
      lowerGenres.has("children");
    if (!isAnimatedOrChildren && !KID_FRIENDLY_SIGNAL_REGEX.test(combinedText)) {
      return false;
    }
  }

  return true;
}
