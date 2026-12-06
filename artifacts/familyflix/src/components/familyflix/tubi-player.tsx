import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import Hls from "hls.js";
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Sparkles,
  ChevronRight,
  Loader2,
  Subtitles,
  Check,
  X,
  Download,
  Settings,
  Zap,
  Clock,
  ExternalLink,
  Lock,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useSubscription } from "@/lib/subscription-context";
import { BrandLogo } from "@/components/familyflix/logo";

interface PlaybackData {
  titleName: string;
  url: string;
  streamType?: string;
  posterUrl?: string | null;
  subtitles?: Array<{ id: string; url: string; language: string; label: string; isDefault?: boolean }>;
}

interface PromotedAdTitle {
  name: string;
  tagline?: string;
  backdropUrl?: string;
  posterUrl?: string;
  slug?: string;
}

interface AdDecisionItem {
  id?: string;
  vastTagUrl?: string | null;
  mediaUrl?: string | null;
  clickThroughUrl?: string | null;
  advertiserName?: string | null;
  title?: string | null;
  tagline?: string | null;
  sponsorBadgeText?: string | null;
  durationSeconds?: number | null;
  skipOffsetSeconds?: number | null;
  isSkippable?: boolean;
  trackingUrls?: {
    start?: string;
    complete?: string;
    skip?: string;
  };
}

function buildFallbackAdPod(placement: "preroll" | "midroll"): AdDecisionItem[] {
  if (placement === "midroll") {
    return [
      {
        id: "ff-local-mid-1",
        advertiserName: "FamilyFlix Ad Network",
        title: "FamilyFlix Free Streaming — Spot 1",
        tagline: "Commercial breaks keep 1,000+ movies & shows 100% free.",
        sponsorBadgeText: "Ad Supported",
        durationSeconds: 15,
        isSkippable: false,
      },
      {
        id: "ff-local-mid-2",
        advertiserName: "FamilyFlix+",
        title: "Watch Ad-Free & Offline in 1080p",
        tagline: "Upgrade to FamilyFlix+ to skip all mid-roll breaks and download titles.",
        sponsorBadgeText: "FamilyFlix+ Upgrade",
        durationSeconds: 20,
        isSkippable: false,
      },
      {
        id: "ff-local-mid-3",
        advertiserName: "DemureGram Platform",
        title: "Returning to your movie shortly",
        tagline: "Playback will resume right where you left off.",
        sponsorBadgeText: "Back Soon",
        durationSeconds: 15,
        isSkippable: false,
      },
    ];
  }
  return [
    {
      id: "ff-local-pre-1",
      advertiserName: "FamilyFlix",
      title: "FamilyFlix Free Streaming",
      tagline: "100% free movies and shows supported by brief ads.",
      sponsorBadgeText: "Free with Ads",
      durationSeconds: 10,
      skipOffsetSeconds: 5,
      isSkippable: true,
    },
    {
      id: "ff-local-pre-2",
      advertiserName: "FamilyFlix+",
      title: "Go Ad-Free with FamilyFlix+",
      tagline: "Zero commercials, offline downloads, and Full HD streaming.",
      sponsorBadgeText: "FamilyFlix+",
      durationSeconds: 15,
      skipOffsetSeconds: 5,
      isSkippable: true,
    },
  ];
}

interface CuePoint {
  timestampSeconds: number;
  formattedTime?: string;
  cueType?: string;
  label: string;
}

interface TubiPlayerProps {
  playback: PlaybackData;
  titleSlug?: string;
  episodeId?: string;
  titleName: string;
  promotedTitle?: PromotedAdTitle | null;
  episodeLabel?: string;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onEnded?: () => void;
  initialTime?: number;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  }
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function TubiPlayer({
  playback,
  titleSlug,
  episodeId,
  titleName,
  promotedTitle,
  episodeLabel,
  onTimeUpdate,
  onEnded,
  initialTime = 0,
}: TubiPlayerProps) {
  const {
    hasAdFree,
    hasUncappedQuality,
    saveToDevice,
    isDownloaded,
    isSubscribed,
    openSubscriptionModal,
  } = useSubscription();

  const effectiveSlug = useMemo(() => {
    if (titleSlug && titleSlug.trim()) return titleSlug.trim();
    if (promotedTitle?.slug) return promotedTitle.slug;
    const match = playback.url.match(/^\/api\/playback\/([^/]+)/);
    if (match?.[1]) return decodeURIComponent(match[1]);
    return "sample-title";
  }, [titleSlug, promotedTitle?.slug, playback.url]);

  // Pre-roll & mid-roll ad state - skip completely if VIP / Ad-Free subscriber
  const [showingAd, setShowingAd] = useState(!hasAdFree);
  const showingAdRef = useRef(showingAd);
  useEffect(() => {
    showingAdRef.current = showingAd;
  }, [showingAd]);

  const [adBreakKind, setAdBreakKind] = useState<"preroll" | "midroll">("preroll");
  const [vastAdTiming, setVastAdTiming] = useState<"pre-roll" | "mid-roll" | "all">("all");
  const vastAdTimingRef = useRef(vastAdTiming);
  useEffect(() => {
    vastAdTimingRef.current = vastAdTiming;
  }, [vastAdTiming]);

  const [adPodQueue, setAdPodQueue] = useState<AdDecisionItem[]>([]);
  const [adPodIndex, setAdPodIndex] = useState(0);
  const [activeBreakInfo, setActiveBreakInfo] = useState<{ index: number; total: number; label: string; resumeAt: number } | null>(null);
  const adSessionIdRef = useRef(`ff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const activeAdRequestRef = useRef(0);

  const [adDurationSec, setAdDurationSec] = useState(30);
  const [adElapsedSec, setAdElapsedSec] = useState(0);
  const [adSkipOffsetSec, setAdSkipOffsetSec] = useState(8);
  const adRemaining = Math.max(0, adDurationSec - adElapsedSec);
  const adPodRemainingTotal = useMemo(() => {
    const later = adPodQueue
      .slice(adPodIndex + 1)
      .reduce((sum, item) => sum + Math.min(120, Math.max(6, Math.round(Number(item?.durationSeconds || 15)))), 0);
    return adRemaining + later;
  }, [adPodQueue, adPodIndex, adRemaining]);
  const [adCanSkip, setAdCanSkip] = useState(false);
  const [adIsSkippable, setAdIsSkippable] = useState(true);
  const adStallTicksRef = useRef(0);
  const adLastVideoTimeRef = useRef(0);
  const [quality, setQuality] = useState(() => (isSubscribed ? "1080p Full HD (Uncapped)" : "720p HD"));
  const [isSavingOffline, setIsSavingOffline] = useState(false);

  useEffect(() => {
    if (hasAdFree) {
      setShowingAd(false);
    }
  }, [hasAdFree]);

  useEffect(() => {
    if (!isSubscribed && (quality.includes("1080p") || quality.includes("4K"))) {
      setQuality("720p HD");
    }
  }, [isSubscribed, quality]);

  const [watermarkBrand, setWatermarkBrand] = useState("FamilyFlix");
  const [watermarkEnabled, setWatermarkEnabled] = useState(true);

  // VAST & Ad network configuration
  const [vastTagUrl, setVastTagUrl] = useState<string | null>(null);
  const [vastMediaUrl, setVastMediaUrl] = useState<string | null>(null);
  const [vastClickThrough, setVastClickThrough] = useState<string | null>(null);
  const [vastImpressions, setVastImpressions] = useState<string[]>([]);
  const [adSponsorName, setAdSponsorName] = useState<string | null>(null);
  const [adSponsorTitle, setAdSponsorTitle] = useState<string | null>(null);
  const [adSponsorTagline, setAdSponsorTagline] = useState<string | null>(null);
  const [activeTrackingUrls, setActiveTrackingUrls] = useState<AdDecisionItem["trackingUrls"]>();
  const [hasFiredImpression, setHasFiredImpression] = useState(false);
  const [adIsMuted, setAdIsMuted] = useState(false);
  const [adSoundBlockedByBrowser, setAdSoundBlockedByBrowser] = useState(false);
  const userMutedAdRef = useRef(false);
  const adVideoRef = useRef<HTMLVideoElement>(null);
  const [gatewayOriginUrl, setGatewayOriginUrl] = useState<string>(() =>
    typeof window !== "undefined" ? window.location.origin : "https://familyflix.demuregram.org"
  );
  const [streamErrorDetail, setStreamErrorDetail] = useState<string | null>(null);

  useEffect(() => {
    const adVid = adVideoRef.current;
    if (!showingAd || !adVid) return;

    let cancelled = false;
    const desiredMuted = userMutedAdRef.current;
    adVid.muted = desiredMuted;
    if (!desiredMuted) {
      adVid.volume = 1;
    }
    setAdIsMuted(desiredMuted);
    setAdSoundBlockedByBrowser(false);

    let cleanupUnlock: (() => void) | undefined;
    adVid.play().catch(() => {
      if (cancelled || !adVideoRef.current) return;
      // Fallback only if browser blocks unmuted autoplay on direct URL load
      adVideoRef.current.muted = true;
      setAdIsMuted(true);
      setAdSoundBlockedByBrowser(true);
      adVideoRef.current.play().catch(() => {});

      const unlockSoundOnGesture = () => {
        if (userMutedAdRef.current || !adVideoRef.current) return;
        adVideoRef.current.muted = false;
        adVideoRef.current.volume = 1;
        setAdIsMuted(false);
        setAdSoundBlockedByBrowser(false);
        adVideoRef.current.play().catch(() => {});
        cleanupUnlock?.();
      };

      window.addEventListener("pointerdown", unlockSoundOnGesture, { capture: true, once: true });
      window.addEventListener("keydown", unlockSoundOnGesture, { capture: true, once: true });
      cleanupUnlock = () => {
        window.removeEventListener("pointerdown", unlockSoundOnGesture, { capture: true });
        window.removeEventListener("keydown", unlockSoundOnGesture, { capture: true });
      };
    });

    return () => {
      cancelled = true;
      cleanupUnlock?.();
    };
  }, [showingAd, vastMediaUrl, adPodIndex]);

  // Mid-roll commercial break cue points (Tubi AVOD)
  const [cuePoints, setCuePoints] = useState<CuePoint[]>([]);
  const cuePointsRef = useRef<CuePoint[]>([]);
  cuePointsRef.current = cuePoints;
  const hasAdFreeRef = useRef(hasAdFree);
  hasAdFreeRef.current = hasAdFree;
  const isScrubbingRef = useRef(false);
  const [approachingCue, setApproachingCue] = useState<number | null>(null);
  const [cueCountdown, setCueCountdown] = useState<number>(0);
  const triggeredCuesRef = useRef<Set<number>>(new Set());
  const midrollResumeTimeRef = useRef<number | null>(null);
  const lastTimeRef = useRef<number>(0);
  const cueRefreshedForDurationRef = useRef<string>("");

  const applyAdItem = useCallback((ad: AdDecisionItem | null | undefined, placement: "preroll" | "midroll") => {
    adStallTicksRef.current = 0;
    adLastVideoTimeRef.current = 0;
    setVastTagUrl(ad?.vastTagUrl || null);
    setVastMediaUrl(ad?.mediaUrl || null);
    setVastClickThrough(ad?.clickThroughUrl || null);
    setAdSponsorName(ad?.advertiserName || "FamilyFlix Ad Network");
    setAdSponsorTitle(
      ad?.title || (placement === "midroll" ? "Commercial Break · FamilyFlix Free Streaming" : "FamilyFlix Free Streaming Sponsor")
    );
    setAdSponsorTagline(ad?.tagline || ad?.sponsorBadgeText || "Ads keep FamilyFlix 100% free.");
    setActiveTrackingUrls(ad?.trackingUrls);
    setVastImpressions([]);
    setAdElapsedSec(0);
    setAdCanSkip(false);
    setHasFiredImpression(false);
    const dur = ad?.durationSeconds
      ? Math.min(120, Math.max(6, Math.round(Number(ad.durationSeconds))))
      : placement === "midroll"
      ? 20
      : 15;
    const skippable = typeof ad?.isSkippable === "boolean" ? ad.isSkippable : placement === "preroll";
    setAdIsSkippable(skippable);
    const skip = ad?.skipOffsetSeconds ? Math.min(20, Math.max(5, Math.round(Number(ad.skipOffsetSeconds)))) : 6;
    setAdDurationSec(dur);
    setAdSkipOffsetSec(Math.min(skip, Math.max(5, dur - 1)));
    if (ad?.trackingUrls?.start) {
      fetch(ad.trackingUrls.start, { keepalive: true }).catch(() => {});
    }
  }, []);

  const requestAdBreak = useCallback(
    (placement: "preroll" | "midroll", breakTime?: number, breakMeta?: { index: number; total: number; label: string }) => {
      const requestId = ++activeAdRequestRef.current;
      const fallbackPod = buildFallbackAdPod(placement);
      setAdBreakKind(placement);
      setAdPodQueue(fallbackPod);
      setAdPodIndex(0);
      setActiveBreakInfo(
        placement === "midroll" && breakMeta
          ? { ...breakMeta, resumeAt: breakTime ?? midrollResumeTimeRef.current ?? 0 }
          : null
      );
      applyAdItem(fallbackPod[0], placement);
      setShowingAd(true);

      const params = new URLSearchParams({
        placement,
        titleSlug: effectiveSlug,
        sessionId: adSessionIdRef.current,
        minAds: placement === "midroll" ? "3" : "2",
        maxAds: placement === "midroll" ? "5" : "3",
      });
      if (episodeId) params.set("episodeId", episodeId);
      if (typeof breakTime === "number" && Number.isFinite(breakTime)) {
        params.set("currentTime", String(Math.round(breakTime)));
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4500);

      fetch(`/api/v1/ads/decision?${params.toString()}`, { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (requestId !== activeAdRequestRef.current) return;
          const rawAds: AdDecisionItem[] = Array.isArray(d?.data?.ads) ? d.data.ads : [];
          if (rawAds.length === 0) return;

          const minCount = placement === "midroll" ? 3 : 1;
          const finalPod = [...rawAds];
          for (const fb of fallbackPod) {
            if (finalPod.length >= minCount) break;
            if (!finalPod.some((existing) => existing.id && existing.id === fb.id)) {
              finalPod.push(fb);
            }
          }

          setAdPodQueue(finalPod);
          setAdPodIndex(0);
          applyAdItem(finalPod[0], placement);
        })
        .catch(() => {
          // Keep pre-seeded fallbackPod running smoothly when ad server or ad-blocked requests fail
        })
        .finally(() => {
          clearTimeout(timeoutId);
        });
    },
    [applyAdItem, effectiveSlug, episodeId]
  );

  const fetchCuePoints = useCallback(
    (durSec?: number) => {
      if (hasAdFree) return;
      const params = new URLSearchParams();
      if (episodeId) params.set("episodeId", episodeId);
      if (durSec && Number.isFinite(durSec) && durSec > 60) {
        params.set("durationSeconds", String(Math.round(durSec)));
      }
      const qs = params.toString() ? `?${params.toString()}` : "";
      fetch(`/api/v1/ads/cue-points/${encodeURIComponent(effectiveSlug)}${qs}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!Array.isArray(data?.cuePoints)) return;
          const sorted = [...data.cuePoints]
            .filter((cp: CuePoint) => Number.isFinite(cp?.timestampSeconds) && cp.timestampSeconds >= 60)
            .sort((a: CuePoint, b: CuePoint) => a.timestampSeconds - b.timestampSeconds);
          setCuePoints(sorted);
        })
        .catch(() => {});
    },
    [hasAdFree, effectiveSlug, episodeId]
  );

  useEffect(() => {
    fetch("/api/v1/monetization/config")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data) return;
        if (data.watermarkText) setWatermarkBrand(data.watermarkText);
        if (typeof data.watermarkEnabled === "boolean") setWatermarkEnabled(data.watermarkEnabled);
        if (data.vastAdTagUrl) setVastTagUrl((prev) => prev || data.vastAdTagUrl);
        if (data.vastAdTiming === "pre-roll" || data.vastAdTiming === "mid-roll" || data.vastAdTiming === "all") {
          setVastAdTiming(data.vastAdTiming);
          if (data.vastAdTiming === "mid-roll" && adBreakKind === "preroll") {
            setShowingAd(false);
          }
        }
      })
      .catch(() => {});
    fetch("/api/site-config")
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => {
        if (cfg?.webtorrentGatewayUrl && !/127\.0\.0\.1|localhost/i.test(String(cfg.webtorrentGatewayUrl))) {
          setGatewayOriginUrl(String(cfg.webtorrentGatewayUrl));
        }
      })
      .catch(() => {});
  }, []);

  // Reset per-title ad triggers & request pre-roll + initial cue points on title change
  useEffect(() => {
    triggeredCuesRef.current = new Set();
    midrollResumeTimeRef.current = null;
    lastTimeRef.current = 0;
    cueRefreshedForDurationRef.current = "";
    setApproachingCue(null);

    if (hasAdFree) {
      setShowingAd(false);
      setCuePoints([]);
      return;
    }

    fetchCuePoints();
    if (vastAdTimingRef.current !== "mid-roll") {
      requestAdBreak("preroll");
    } else {
      setShowingAd(false);
    }
  }, [hasAdFree, effectiveSlug, episodeId, fetchCuePoints, requestAdBreak]);

  // Parse VAST 3.0 / 4.0 XML Feed client-side if server-side resolver didn't yield direct mediaUrl
  useEffect(() => {
    if (!showingAd || !vastTagUrl || vastMediaUrl) return;
    const currentTagUrl = vastTagUrl;

    let isMounted = true;
    async function loadVast() {
      try {
        const res = await fetch(currentTagUrl);
        if (!res.ok) return;
        const text = await res.text();
        if (!text || !text.includes("<VAST")) return;
        const parser = new DOMParser();
        const xml = parser.parseFromString(text, "application/xml");

        const mediaNodes = Array.from(xml.querySelectorAll("MediaFile"));
        const mp4Node = mediaNodes.find((m) => m.getAttribute("type")?.includes("mp4")) || mediaNodes[0];
        const mediaUrl = mp4Node?.textContent?.trim() || null;

        const durationText = xml.querySelector("Duration")?.textContent?.trim();
        let parsedDurationSec: number | null = null;
        if (durationText) {
          const parts = durationText.split(":").map((p) => parseFloat(p));
          if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
            parsedDurationSec = Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
          } else if (parts.length === 1 && Number.isFinite(parts[0])) {
            parsedDurationSec = Math.round(parts[0]);
          }
        }

        const impNodes = Array.from(xml.querySelectorAll("Impression"));
        const impressions = impNodes.map((n) => n.textContent?.trim()).filter(Boolean) as string[];

        const clickNode = xml.querySelector("ClickThrough");
        const clickThrough = clickNode?.textContent?.trim() || null;
        const xmlTitle = xml.querySelector("AdTitle")?.textContent?.trim() || null;
        const xmlAdvertiser = xml.querySelector("Advertiser")?.textContent?.trim() || null;

        if (isMounted) {
          if (parsedDurationSec && parsedDurationSec > 0) {
            setAdDurationSec(Math.min(120, Math.max(15, parsedDurationSec)));
          }
          if (xmlTitle) setAdSponsorTitle((prev) => prev || xmlTitle);
          if (xmlAdvertiser) setAdSponsorName((prev) => prev || xmlAdvertiser);
          if (mediaUrl) {
            setVastMediaUrl(mediaUrl);
            setVastClickThrough(clickThrough);
            setVastImpressions(impressions);
          }
        }
      } catch {
        // Fallback gracefully to timed sponsor commercial slate
      }
    }
    loadVast();
    return () => {
      isMounted = false;
    };
  }, [showingAd, vastTagUrl, vastMediaUrl]);

  // Playback state
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedPercent, setBufferedPercent] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [pulseIcon, setPulseIcon] = useState<"play" | "pause" | null>(null);
  const [hasError, setHasError] = useState(false);

  // Audio & Subtitles settings (English by default, like Tubi)
  const [audioTrack, setAudioTrack] = useState("English (Original)");
  const [subtitleTrack, setSubtitleTrack] = useState("Off");
  const [showSettings, setShowSettings] = useState(false);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const noticeTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Secondary preview video ref for live frame capture during scrubber hold & hover
  const previewVideoRef = useRef<HTMLVideoElement>(null);
  const previewHlsRef = useRef<Hls | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);

  // Scrubber hover & drag states (Tubi Timeline Preview)
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [isHoveringTimeline, setIsHoveringTimeline] = useState(false);
  const [hoverTime, setHoverTime] = useState(0);
  const [hoverPercent, setHoverPercent] = useState(0);

  // Tubi-Style Resume & Position Restoration
  const hasSeekedInitialRef = useRef(false);
  const [showResumeBanner, setShowResumeBanner] = useState(false);
  const [resumedPosition, setResumedPosition] = useState(0);
  const resumeTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pulseTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const waitingTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Initialize secondary preview video stream ONLY for external CDN streams (never compete with backend /api/playback streams)
  useEffect(() => {
    const pVideo = previewVideoRef.current;
    if (!pVideo || !playback?.url || playback.url.startsWith("/api/playback/")) return;

    const isHls = /\.m3u8(?:$|[?#])/i.test(playback.url);
    if (isHls && !pVideo.canPlayType("application/vnd.apple.mpegurl") && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        maxBufferLength: 10,
        maxMaxBufferLength: 20,
      });
      previewHlsRef.current = hls;
      hls.loadSource(playback.url);
      hls.attachMedia(pVideo);
    } else {
      pVideo.preload = "metadata";
      pVideo.src = playback.url;
    }

    return () => {
      if (previewHlsRef.current) {
        previewHlsRef.current.destroy();
        previewHlsRef.current = null;
      }
      pVideo.removeAttribute("src");
      pVideo.load();
    };
  }, [playback?.url]);

  function triggerNotice(text: string) {
    setNoticeText(text);
    if (noticeTimeoutRef.current) clearTimeout(noticeTimeoutRef.current);
    noticeTimeoutRef.current = setTimeout(() => {
      setNoticeText(null);
    }, 2400);
  }

  const handleStartFromBeginning = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    triggeredCuesRef.current = new Set();
    midrollResumeTimeRef.current = null;
    lastTimeRef.current = 0;
    video.currentTime = 0;
    setCurrentTime(0);
    setShowResumeBanner(false);
    triggerNotice("Playing from beginning");
    if (onTimeUpdate) onTimeUpdate(0, video.duration || 0);
  }, [onTimeUpdate]);

  const performInitialSeek = useCallback(
    (video: HTMLVideoElement, targetSeconds: number) => {
      if (hasSeekedInitialRef.current || targetSeconds <= 0) return;
      const vidDuration = video.duration || 0;
      if (vidDuration > 0 && (targetSeconds >= vidDuration - 15 || targetSeconds / vidDuration >= 0.95)) {
        video.currentTime = 0;
        lastTimeRef.current = 0;
        hasSeekedInitialRef.current = true;
        return;
      }
      try {
        video.currentTime = targetSeconds;
        lastTimeRef.current = targetSeconds;
        cuePoints.forEach((cp) => {
          if (cp.timestampSeconds < targetSeconds - 1) {
            triggeredCuesRef.current.add(cp.timestampSeconds);
          }
        });
        hasSeekedInitialRef.current = true;
        setResumedPosition(targetSeconds);
        setShowResumeBanner(true);
        if (resumeTimeoutRef.current) clearTimeout(resumeTimeoutRef.current);
        resumeTimeoutRef.current = setTimeout(() => {
          setShowResumeBanner(false);
        }, 6000);
      } catch {}
    },
    [cuePoints]
  );

  // Controls visibility management
  const showControls = useCallback(() => {
    setControlsVisible(true);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    if (isPlaying && !showSettings) {
      controlsTimeoutRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 3000);
    }
  }, [isPlaying, showSettings]);

  // Timeline scrub / hover tracking
  const updateScrubTime = useCallback(
    (clientX: number) => {
      const el = timelineRef.current;
      if (!el || duration <= 0) return 0;
      const rect = el.getBoundingClientRect();
      const x = Math.max(0, Math.min(clientX - rect.left, rect.width));
      const percent = (x / rect.width) * 100;
      const target = (x / rect.width) * duration;

      setHoverPercent(percent);
      setHoverTime(target);

      const pVideo = previewVideoRef.current;
      if (pVideo && Number.isFinite(target)) {
        pVideo.currentTime = target;
      }
      return target;
    },
    [duration]
  );

  const handleTimelinePointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      setShowResumeBanner(false);
      isScrubbingRef.current = true;
      setIsScrubbing(true);
      setIsHoveringTimeline(true);
      const target = updateScrubTime(e.clientX);
      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {}
      showControls();
      if (videoRef.current && Number.isFinite(target)) {
        if (target < lastTimeRef.current) {
          lastTimeRef.current = target;
        }
        videoRef.current.currentTime = target;
        setCurrentTime(target);
      }
    },
    [updateScrubTime, showControls]
  );

  const handleTimelinePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (isScrubbing) {
        const target = updateScrubTime(e.clientX);
        if (videoRef.current && Number.isFinite(target)) {
          if (target < lastTimeRef.current) {
            lastTimeRef.current = target;
          }
          videoRef.current.currentTime = target;
          setCurrentTime(target);
        }
      } else {
        updateScrubTime(e.clientX);
      }
    },
    [isScrubbing, updateScrubTime]
  );

  const handleTimelinePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (isScrubbing) {
        isScrubbingRef.current = false;
        setIsScrubbing(false);
        setIsHoveringTimeline(false);
        try {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {}
        const target = updateScrubTime(e.clientX);
        if (videoRef.current && Number.isFinite(target)) {
          if (target < lastTimeRef.current) {
            lastTimeRef.current = target;
          }
          videoRef.current.currentTime = target;
          setCurrentTime(target);
          if (onTimeUpdate) onTimeUpdate(target, duration);
        }
      }
    },
    [isScrubbing, updateScrubTime, onTimeUpdate, duration]
  );

  // Ad elapsed timer (runs without premature cutoff; recovers automatically if creative stream stalls or is blocked)
  useEffect(() => {
    if (!showingAd) return;
    adStallTicksRef.current = 0;
    adLastVideoTimeRef.current = adVideoRef.current?.currentTime ?? 0;
    const timer = setInterval(() => {
      const adVid = adVideoRef.current;
      if (vastMediaUrl && adVid) {
        const cur = Number.isFinite(adVid.currentTime) ? adVid.currentTime : 0;
        const progressing = !adVid.paused && !adVid.ended && cur > adLastVideoTimeRef.current + 0.05;
        if (progressing) {
          adLastVideoTimeRef.current = cur;
          adStallTicksRef.current = 0;
        } else {
          adStallTicksRef.current += 1;
          if (adStallTicksRef.current >= 4) {
            adStallTicksRef.current = 0;
            setVastMediaUrl(null);
            setAdDurationSec((d) => Math.min(d, 8));
            setAdElapsedSec((prev) => prev + 1);
          }
          return;
        }
      }
      setAdElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [showingAd, vastMediaUrl, adPodIndex]);

  const startMainVideoPlayback = useCallback((video: HTMLVideoElement | null) => {
    if (!video) return;
    if (waitingTimeoutRef.current) {
      clearTimeout(waitingTimeoutRef.current);
      waitingTimeoutRef.current = null;
    }
    setHasError(false);
    setStreamErrorDetail(null);
    if (video.error) {
      setIsBuffering(true);
      video.load();
    }
    video.play().then(() => {
      setIsPlaying(true);
      setIsBuffering(false);
    }).catch(() => {
      video.muted = true;
      setIsMuted(true);
      video.play().then(() => {
        setIsPlaying(true);
        setIsBuffering(false);
      }).catch(() => {
        setIsPlaying(false);
        if (video.readyState >= 2) setIsBuffering(false);
      });
    });
  }, []);

  const finishCurrentAd = useCallback(
    (reason: "complete" | "skip") => {
      const trackUrl = reason === "skip" ? activeTrackingUrls?.skip : activeTrackingUrls?.complete;
      if (trackUrl) {
        fetch(trackUrl, { keepalive: true }).catch(() => {});
      }

      const nextIndex = adPodIndex + 1;
      if (nextIndex < adPodQueue.length) {
        setAdPodIndex(nextIndex);
        applyAdItem(adPodQueue[nextIndex], adBreakKind);
        return;
      }

      setShowingAd(false);
      setActiveBreakInfo(null);
      if (adVideoRef.current) {
        adVideoRef.current.pause();
      }
      const video = videoRef.current;
      if (video && midrollResumeTimeRef.current !== null) {
        const resumeAt = midrollResumeTimeRef.current;
        if (Math.abs(video.currentTime - resumeAt) > 0.5) {
          try {
            video.currentTime = resumeAt;
          } catch {}
        }
        lastTimeRef.current = resumeAt;
        setCurrentTime(resumeAt);
        midrollResumeTimeRef.current = null;
      }
      startMainVideoPlayback(video);
    },
    [activeTrackingUrls, adBreakKind, adPodIndex, adPodQueue, applyAdItem, startMainVideoPlayback]
  );

  const handleSkipAd = useCallback(() => {
    if (!adCanSkip) return;
    finishCurrentAd("skip");
  }, [adCanSkip, finishCurrentAd]);

  const handleAdPlay = useCallback(() => {
    if (!hasFiredImpression && vastImpressions.length > 0) {
      setHasFiredImpression(true);
      vastImpressions.forEach((impUrl) => {
        try {
          fetch(impUrl, { mode: "no-cors", credentials: "omit" }).catch(() => {});
        } catch {}
      });
    }
  }, [hasFiredImpression, vastImpressions]);

  const handleAdEnded = useCallback(() => {
    finishCurrentAd("complete");
  }, [finishCurrentAd]);

  useEffect(() => {
    if (!showingAd) return;
    if (adIsSkippable && adElapsedSec >= adSkipOffsetSec && !adCanSkip) {
      setAdCanSkip(true);
    }
    if (adElapsedSec >= adDurationSec) {
      handleAdEnded();
    }
  }, [showingAd, adIsSkippable, adElapsedSec, adDurationSec, adSkipOffsetSec, adCanSkip, handleAdEnded]);

  const triggerPulse = useCallback((type: "play" | "pause") => {
    setPulseIcon(type);
    if (pulseTimeoutRef.current) clearTimeout(pulseTimeoutRef.current);
    pulseTimeoutRef.current = setTimeout(() => {
      setPulseIcon(null);
    }, 600);
  }, []);

  const togglePlay = useCallback(() => {
    setShowResumeBanner(false);
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play().then(() => {
        setIsPlaying(true);
        triggerPulse("play");
      }).catch(() => {});
    } else {
      video.pause();
      setIsPlaying(false);
      triggerPulse("pause");
      setControlsVisible(true);
    }
  }, [triggerPulse]);

  const skipSeconds = useCallback((delta: number) => {
    setShowResumeBanner(false);
    const video = videoRef.current;
    if (!video) return;
    const next = Math.max(0, Math.min(video.currentTime + delta, video.duration || 0));
    if (delta < 0) {
      lastTimeRef.current = next;
    }
    video.currentTime = next;
    showControls();
  }, [showControls]);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    video.muted = nextMuted;
    setIsMuted(nextMuted);
    if (nextMuted && volume === 0) {
      setVolume(0.8);
      video.volume = 0.8;
    }
  }, [volume]);

  const handleVolumeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    const video = videoRef.current;
    if (!video) return;
    video.volume = val;
    setVolume(val);
    const muted = val === 0;
    video.muted = muted;
    setIsMuted(muted);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const container = containerRef.current;
    if (!container) return;
    if (!document.fullscreenElement) {
      await container.requestFullscreen?.().catch(() => {});
      setIsFullscreen(true);
    } else {
      await document.exitFullscreen?.().catch(() => {});
      setIsFullscreen(false);
    }
  }, []);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const initialTimeRef = useRef(initialTime);
  initialTimeRef.current = initialTime;

  // Video source loading, preloading & HLS handling (never reload on showingAd toggle or async progress updates!)
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playback?.url) return;

    setHasError(false);
    hasSeekedInitialRef.current = false;

    const isHls = /\.m3u8(?:$|[?#])/i.test(playback.url);
    let hlsInstance: Hls | null = null;

    if (isHls && !video.canPlayType("application/vnd.apple.mpegurl")) {
      if (Hls.isSupported()) {
        hlsInstance = new Hls({ enableWorker: true });
        hlsInstance.loadSource(playback.url);
        hlsInstance.attachMedia(video);
        hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
          if (initialTimeRef.current > 0) performInitialSeek(video, initialTimeRef.current);
          if (!showingAdRef.current) {
            startMainVideoPlayback(video);
          }
        });
        hlsInstance.on(Hls.Events.ERROR, (_evt, data) => {
          if (data.fatal) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                hlsInstance?.startLoad();
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                hlsInstance?.recoverMediaError();
                break;
              default:
                if (!showingAdRef.current) setHasError(true);
                break;
            }
          }
        });
      }
    } else {
      if (!video.src || !video.src.includes(playback.url)) {
        video.src = playback.url;
        video.preload = "auto";
        video.load();
      }
      if (!showingAdRef.current) {
        startMainVideoPlayback(video);
      } else {
        video.preload = "auto";
        video.pause();
      }
    }

    return () => {
      if (hlsInstance) hlsInstance.destroy();
    };
  }, [playback?.url, performInitialSeek, startMainVideoPlayback]);

  // Apply async saved progress seek cleanly once metadata is ready without reloading stream
  useEffect(() => {
    const video = videoRef.current;
    if (!video || initialTime <= 0 || hasSeekedInitialRef.current) return;
    if (video.readyState >= 1) {
      performInitialSeek(video, initialTime);
    }
  }, [initialTime, performInitialSeek]);

  // Handle Subtitle track change on HTML5 video
  const handleSubtitleChange = useCallback((sub: string) => {
    const video = videoRef.current;
    if (!video || !video.textTracks) return;
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      if (sub === "Off") {
        track.mode = "disabled";
      } else if (sub.startsWith("English") && track.language.startsWith("en")) {
        track.mode = "showing";
      } else if (sub.startsWith("Spanish") && track.language.startsWith("es")) {
        track.mode = "showing";
      } else {
        track.mode = "disabled";
      }
    }
  }, []);

  // Video listeners
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const clearWaitingTimer = () => {
      if (waitingTimeoutRef.current) {
        clearTimeout(waitingTimeoutRef.current);
        waitingTimeoutRef.current = null;
      }
    };

    const onTime = () => {
      const cur = video.currentTime;
      const prev = lastTimeRef.current;
      setCurrentTime(cur);
      if (!video.paused && cur > 0) {
        clearWaitingTimer();
        setIsBuffering(false);
        setIsPlaying(true);
      }
      if (onTimeUpdate) onTimeUpdate(cur, video.duration || 0);

      if (video.buffered.length > 0 && video.duration > 0) {
        const bufferedEnd = video.buffered.end(video.buffered.length - 1);
        setBufferedPercent(Math.min(100, (bufferedEnd / video.duration) * 100));
      }

      // Mid-roll commercial break detection (Tubi AVOD)
      const activeCues = cuePointsRef.current;
      const midrollsEnabled = vastAdTimingRef.current !== "pre-roll";
      if (!hasAdFreeRef.current && midrollsEnabled && !showingAdRef.current && !isScrubbingRef.current && activeCues.length > 0) {
        const upcoming = activeCues.find(
          (cp) => cp.timestampSeconds > cur && cp.timestampSeconds - cur <= 10 && !triggeredCuesRef.current.has(cp.timestampSeconds)
        );
        if (upcoming) {
          setApproachingCue(upcoming.timestampSeconds);
          setCueCountdown(Math.max(1, Math.ceil(upcoming.timestampSeconds - cur)));
        } else {
          setApproachingCue(null);
        }

        // Trigger when active playback reaches or seeks forward past an untriggered cue point
        const crossed = cur >= prev - 1
          ? activeCues.filter(
              (cp) =>
                !triggeredCuesRef.current.has(cp.timestampSeconds) &&
                cur >= cp.timestampSeconds &&
                (cur - cp.timestampSeconds <= 15 || prev < cp.timestampSeconds)
            )
          : [];

        if (crossed.length > 0) {
          crossed.forEach((cp) => triggeredCuesRef.current.add(cp.timestampSeconds));
          const hit = crossed[crossed.length - 1];
          const hitIdx = activeCues.findIndex((c) => c.timestampSeconds === hit.timestampSeconds);
          setApproachingCue(null);
          midrollResumeTimeRef.current = cur;
          lastTimeRef.current = cur;
          video.pause();
          setIsPlaying(false);
          requestAdBreak("midroll", cur, {
            index: hitIdx >= 0 ? hitIdx + 1 : 1,
            total: activeCues.length,
            label: hit.label || "Commercial Break",
          });
          return;
        }
      }

      lastTimeRef.current = cur;
    };

    const onLoadedMetadata = () => {
      clearWaitingTimer();
      const vidDur = video.duration || 0;
      setDuration(vidDur);
      setIsBuffering(false);
      if (vidDur > 60 && cueRefreshedForDurationRef.current !== `${effectiveSlug}:${episodeId || ""}:${Math.round(vidDur)}`) {
        cueRefreshedForDurationRef.current = `${effectiveSlug}:${episodeId || ""}:${Math.round(vidDur)}`;
        fetchCuePoints(vidDur);
      }
      if (initialTimeRef.current > 0) {
        performInitialSeek(video, initialTimeRef.current);
      }
    };

    const onCanPlay = () => {
      clearWaitingTimer();
      setIsBuffering(false);
      retryCount = 0;
      if (initialTimeRef.current > 0 && !hasSeekedInitialRef.current) {
        performInitialSeek(video, initialTimeRef.current);
      }
    };

    const onWaiting = () => {
      clearWaitingTimer();
      waitingTimeoutRef.current = setTimeout(() => {
        if (videoRef.current && videoRef.current.readyState < 3) {
          setIsBuffering(true);
        }
      }, 450);
    };
    const onPlaying = () => {
      clearWaitingTimer();
      setIsBuffering(false);
      setIsPlaying(true);
      setHasError(false);
      retryCount = 0;
    };
    const onPause = () => {
      clearWaitingTimer();
      setIsPlaying(false);
    };
    let retryCount = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let resumeOnRetrySec = 0;
    const warmEndpoint = playback?.url?.startsWith("/api/playback/")
      ? playback.url.replace(/\/media(?:\?.*)?$/, "/warm")
      : null;

    const triggerWarmPing = () => {
      if (warmEndpoint) {
        fetch(warmEndpoint, { method: "POST" }).catch(() => {});
      }
    };

    const origOnLoadedForRetry = () => {
      if (resumeOnRetrySec > 2 && video.duration && Number.isFinite(video.duration)) {
        const target = Math.min(resumeOnRetrySec, Math.max(0, video.duration - 1));
        resumeOnRetrySec = 0;
        try { video.currentTime = target; } catch {}
      }
    };
    const reportPlaybackError = () => {
      if (playback?.url?.startsWith("/api/")) {
        fetch(playback.url, { headers: { Range: "bytes=0-1023" } })
          .then(async (res) => {
            if (res.ok || res.status === 206) {
              // Stream just became ready — recover seamlessly without showing error screen
              if (videoRef.current) {
                setHasError(false);
                setStreamErrorDetail(null);
                setIsBuffering(true);
                videoRef.current.load();
                if (!showingAdRef.current) {
                  videoRef.current.play().catch(() => {});
                }
              }
              return;
            }
            const data = await res.json().catch(() => null) as { error?: string; gatewayUrl?: string } | null;
            if (data?.gatewayUrl && !/127\.0\.0\.1|localhost/i.test(data.gatewayUrl)) {
              setGatewayOriginUrl(data.gatewayUrl);
            }
            if (data?.error) setStreamErrorDetail(data.error);
            if (!showingAdRef.current) {
              setHasError(true);
              setIsBuffering(false);
            }
          })
          .catch(() => {
            if (!showingAdRef.current) {
              setHasError(true);
              setIsBuffering(false);
            }
          });
      } else {
        setHasError(true);
        setIsBuffering(false);
      }
    };
    const onError = () => {
      const cur = videoRef.current?.currentTime || 0;
      if (cur > 2) resumeOnRetrySec = cur;
      // Keep retrying silently in background even while pre-roll ads play so the movie is buffered when ads end
      const maxRetries = showingAdRef.current ? 8 : 6;
      if (retryCount < maxRetries) {
        retryCount += 1;
        const delays = [1200, 2000, 3000, 4500, 6000, 8000, 10000, 10000];
        const delayMs = delays[Math.min(retryCount - 1, delays.length - 1)];
        setHasError(false);
        if (!showingAdRef.current) setIsBuffering(true);
        triggerWarmPing();
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          const v = videoRef.current;
          if (!v) return;
          v.load();
          if (!showingAdRef.current) {
            v.play().catch(() => {});
          } else {
            v.pause();
          }
        }, delayMs);
        return;
      }
      if (!showingAdRef.current) {
        reportPlaybackError();
      }
    };
    const onEndedInternal = () => {
      if (showingAdRef.current) return;
      setIsPlaying(false);
      if (onEnded) onEnded();
    };

    video.addEventListener("timeupdate", onTime);
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("loadedmetadata", origOnLoadedForRetry);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    video.addEventListener("error", onError);
    video.addEventListener("ended", onEndedInternal);

    return () => {
      if (retryTimer) clearTimeout(retryTimer);
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("loadedmetadata", origOnLoadedForRetry);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("error", onError);
      video.removeEventListener("ended", onEndedInternal);
    };
  }, [onTimeUpdate, onEnded, performInitialSeek, playback?.url, fetchCuePoints, requestAdBreak, effectiveSlug, episodeId]);

  // Recover stalls automatically via /warm + soft reload before ever surfacing a stream error
  useEffect(() => {
    if (!isBuffering || showingAd || hasError) return;
    const warmUrl = playback?.url?.startsWith("/api/playback/")
      ? playback.url.replace(/\/media(?:\?.*)?$/, "/warm")
      : null;

    const softKick1 = setTimeout(() => {
      const video = videoRef.current;
      if (video && video.readyState < 3 && video.buffered.length === 0) {
        if (warmUrl) fetch(warmUrl, { method: "POST" }).catch(() => {});
      }
    }, 8_000);

    const softKick2 = setTimeout(() => {
      const video = videoRef.current;
      if (video && video.readyState < 3 && video.buffered.length === 0) {
        if (warmUrl) fetch(warmUrl, { method: "POST" }).catch(() => {});
        video.load();
        video.play().catch(() => {});
      }
    }, 22_000);

    const stallTimer = setTimeout(() => {
      const video = videoRef.current;
      if (video && video.readyState < 3 && video.buffered.length === 0) {
        if (playback?.url?.startsWith("/api/")) {
          fetch(playback.url, { headers: { Range: "bytes=0-1023" } })
            .then(async (res) => {
              if (res.ok || res.status === 206) {
                video.load();
                video.play().catch(() => {});
                return;
              }
              const data = await res.json().catch(() => null) as { error?: string; gatewayUrl?: string } | null;
              if (data?.gatewayUrl && !/127\.0\.0\.1|localhost/i.test(data.gatewayUrl)) {
                setGatewayOriginUrl(data.gatewayUrl);
              }
              if (data?.error) setStreamErrorDetail(data.error);
              setHasError(true);
              setIsBuffering(false);
            })
            .catch(() => {
              setHasError(true);
              setIsBuffering(false);
            });
        } else {
          setHasError(true);
          setIsBuffering(false);
        }
      }
    }, 65_000);
    return () => {
      clearTimeout(softKick1);
      clearTimeout(softKick2);
      clearTimeout(stallTimer);
    };
  }, [isBuffering, showingAd, hasError, playback?.url]);

  // Tubi Keyboard Shortcuts: Space/K (Play), Left/Right/J/L (Seek 10s), Up/Down (Volume), M (Mute), F (Fullscreen), C (Captions)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const video = videoRef.current;
      if (!video || showingAd) return;

      switch (e.key) {
        case " ":
        case "k":
        case "K":
          e.preventDefault();
          togglePlay();
          break;
        case "ArrowLeft":
        case "j":
        case "J":
          e.preventDefault();
          skipSeconds(-10);
          triggerNotice("Rewind 10s");
          break;
        case "ArrowRight":
        case "l":
        case "L":
          e.preventDefault();
          skipSeconds(10);
          triggerNotice("Fast forward 10s");
          break;
        case "ArrowUp":
          e.preventDefault();
          setVolume((v) => {
            const next = Math.min(1, Math.round((v + 0.1) * 10) / 10);
            if (video) video.volume = next;
            return next;
          });
          triggerNotice("Volume Up");
          break;
        case "ArrowDown":
          e.preventDefault();
          setVolume((v) => {
            const next = Math.max(0, Math.round((v - 0.1) * 10) / 10);
            if (video) video.volume = next;
            return next;
          });
          triggerNotice("Volume Down");
          break;
        case "m":
        case "M":
          e.preventDefault();
          toggleMute();
          triggerNotice(video.muted ? "Muted" : "Unmuted");
          break;
        case "f":
        case "F":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "c":
        case "C":
          e.preventDefault();
          setSubtitleTrack((cur) => {
            const next = cur === "Off" ? "English (CC)" : "Off";
            handleSubtitleChange(next);
            triggerNotice(`Captions: ${next}`);
            return next;
          });
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [togglePlay, skipSeconds, toggleMute, toggleFullscreen, handleSubtitleChange, showingAd]);

  const handleScrubberChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const targetTime = parseFloat(e.target.value);
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = targetTime;
    setCurrentTime(targetTime);
  }, []);

  const playedPercent = useMemo(() => {
    if (!duration || duration <= 0) return 0;
    return Math.min(100, (currentTime / duration) * 100);
  }, [currentTime, duration]);

  const adBackdrop = promotedTitle?.backdropUrl || promotedTitle?.posterUrl || playback.posterUrl || "https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=1440&h=810&q=70";
  const adTitle = promotedTitle?.name || titleName;
  const adTagline = promotedTitle?.tagline || "Free streaming with zero subscription fees.";

  const sponsorHref =
    vastClickThrough ||
    (typeof window !== "undefined" ? window.location.origin : "https://familyflix.demuregram.org");
  const displaySponsorTitle = adSponsorTitle || adTitle;
  const displaySponsorTagline = adSponsorTagline || adTagline;

  return (
    <div className="space-y-2.5">
      <div
        ref={containerRef}
        onMouseMove={showControls}
        onClick={showControls}
        className="group relative aspect-video w-full max-h-[65vh] overflow-hidden rounded-2xl bg-black shadow-[0_30px_90px_-25px_rgba(0,0,0,0.95)] ring-1 ring-white/10 select-none"
      >
        {/* -------------------- AD PLAYBACK VIEWPORT (CLEAN, ZERO PROMO OVERLAP) -------------------- */}
        {showingAd ? (
          <div className="absolute inset-0 z-30 overflow-hidden bg-[#0a0714] animate-fade-in select-none">
            {vastMediaUrl ? (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-black">
                <video
                  ref={adVideoRef}
                  src={vastMediaUrl}
                  autoPlay
                  playsInline
                  controlsList="nodownload noremoteplayback"
                  disablePictureInPicture
                  muted={adIsMuted}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onLoadedMetadata={(e) => {
                    const dur = e.currentTarget.duration;
                    if (Number.isFinite(dur) && dur > 0) {
                      setAdDurationSec(Math.min(120, Math.max(5, Math.round(dur))));
                    }
                  }}
                  onPlay={handleAdPlay}
                  onEnded={handleAdEnded}
                  onError={() => {
                    setVastMediaUrl(null);
                    setAdDurationSec((d) => Math.min(d, 8));
                  }}
                  onClick={() => {
                    if (vastClickThrough) {
                      window.open(vastClickThrough, "_blank", "noopener,noreferrer");
                    }
                  }}
                  className="h-full w-full object-contain cursor-pointer"
                />
              </div>
            ) : (
              <>
                {/* Clean Commercial Slate - Zero Text Collision */}
                <div className="absolute inset-0 bg-gradient-to-br from-[#0e0820] via-[#150d2c] to-[#07040d]" />
                <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_50%_40%,_rgba(124,58,237,0.22)_0%,_transparent_70%)]" />
                <div className="absolute inset-0 ring-1 ring-inset ring-white/10 rounded-2xl pointer-events-none" />

                <div className="pointer-events-none absolute inset-x-0 top-14 bottom-16 hidden sm:flex items-center justify-center">
                  <div className="grid size-14 place-items-center rounded-2xl bg-white/[0.05] border border-white/10 shadow-2xl backdrop-blur-md">
                    <BrandLogo className="size-8 fill-white/80 text-white/80" />
                  </div>
                </div>
              </>
            )}

            {/* Slim Top Strip - AD pill on left, Countdown on right */}
            <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 p-3 sm:p-4">
              <div className="flex items-center gap-2">
                <span className="rounded bg-amber-400 text-black px-2 py-0.5 text-[10px] sm:text-[11px] font-black uppercase tracking-wider shadow-md">
                  AD
                </span>
                {adPodQueue.length >= 1 ? (
                  <span className="rounded-full border border-white/15 bg-black/65 px-2.5 py-0.5 text-[10px] font-bold text-white/90 backdrop-blur-md">
                    Ad {adPodIndex + 1} of {adPodQueue.length}
                  </span>
                ) : null}
                {adBreakKind === "midroll" && activeBreakInfo ? (
                  <span className="hidden sm:inline-block rounded-full border border-purple-400/30 bg-purple-950/75 px-2.5 py-0.5 text-[10px] font-semibold text-purple-200 backdrop-blur-md">
                    Break {activeBreakInfo.index} of {activeBreakInfo.total}
                  </span>
                ) : null}
              </div>

              <div className="rounded-full border border-white/20 bg-black/70 px-3 py-1 text-[11px] sm:text-[12px] font-semibold tabular-nums text-white/90 backdrop-blur-md">
                {adRemaining > 0 ? (
                  <>
                    Ad · <span className="font-bold text-amber-300">{formatTime(adRemaining)}</span>
                    {adPodQueue.length > 1 ? (
                      <span className="ml-1.5 text-white/65">· Break {formatTime(adPodRemainingTotal)}</span>
                    ) : null}
                  </>
                ) : (
                  adBreakKind === "midroll" ? "Resuming title..." : "Starting presentation..."
                )}
              </div>
            </div>

            {/* Slim Bottom Controls - Mute on left (video ad only), Skip on right */}
            <div className="pointer-events-none absolute inset-x-0 bottom-3 sm:bottom-4 z-20 flex items-center justify-between gap-3 px-3 sm:px-5">
              <div className="pointer-events-auto">
                {vastMediaUrl ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = !adIsMuted;
                      userMutedAdRef.current = next;
                      setAdSoundBlockedByBrowser(false);
                      if (adVideoRef.current) {
                        adVideoRef.current.muted = next;
                        if (!next) {
                          adVideoRef.current.volume = volume > 0 ? volume : 1;
                          adVideoRef.current.play().catch(() => {});
                        }
                      }
                      setAdIsMuted(next);
                    }}
                    className="flex items-center gap-1.5 rounded-full bg-black/75 border border-white/20 px-3 py-1.5 text-xs font-semibold text-white backdrop-blur-md hover:bg-black/90 transition shadow-lg"
                  >
                    {adIsMuted ? <VolumeX size={14} className="text-amber-400" /> : <Volume2 size={14} className="text-white" />}
                    <span>
                      {adIsMuted
                        ? adSoundBlockedByBrowser
                          ? "Tap to Unmute Ad"
                          : "Unmute Ad"
                        : "Mute Ad"}
                    </span>
                  </button>
                ) : null}
              </div>

              <div className="pointer-events-auto shrink-0">
                {!adIsSkippable ? (
                  <div
                    className="button-skip-countdown"
                    style={{
                      backgroundColor: "rgba(14, 10, 24, 0.95)",
                      color: "#ffffff",
                      borderColor: "rgba(255, 255, 255, 0.25)",
                    }}
                    data-testid="status-nonskippable-ad"
                  >
                    <Clock size={15} className="text-amber-400 shrink-0" style={{ color: "#fbbf24" }} />
                    <span style={{ color: "#ffffff", fontWeight: 700 }}>
                      Commercial · Ad {adPodIndex + 1} of {Math.max(1, adPodQueue.length)}
                    </span>
                    <span
                      className="rounded-md px-1.5 py-0.5 text-xs font-black tabular-nums"
                      style={{
                        backgroundColor: "rgba(245, 158, 11, 0.25)",
                        color: "#fde047",
                        border: "1px solid rgba(245, 158, 11, 0.5)",
                      }}
                    >
                      {formatTime(adRemaining)}
                    </span>
                  </div>
                ) : adCanSkip ? (
                  <button
                    type="button"
                    onClick={handleSkipAd}
                    className="button-skip-ready"
                    style={{
                      backgroundColor: "#f59e0b",
                      color: "#000000",
                      fontWeight: 900,
                    }}
                    data-testid="button-skip-ad"
                  >
                    <span style={{ color: "#000000", fontWeight: 900 }}>Skip Ad</span>
                    <ChevronRight size={18} strokeWidth={3.5} style={{ color: "#000000" }} />
                  </button>
                ) : (
                  <div
                    className="button-skip-countdown"
                    style={{
                      backgroundColor: "rgba(14, 10, 24, 0.95)",
                      color: "#ffffff",
                      borderColor: "rgba(255, 255, 255, 0.35)",
                    }}
                    data-testid="button-skip-countdown"
                  >
                    <Clock size={15} className="text-amber-400 shrink-0" style={{ color: "#fbbf24" }} />
                    <span style={{ color: "#ffffff", fontWeight: 700 }}>Skip in</span>
                    <span
                      className="rounded-md px-1.5 py-0.5 text-xs font-black tabular-nums"
                      style={{
                        backgroundColor: "rgba(245, 158, 11, 0.25)",
                        color: "#fde047",
                        border: "1px solid rgba(245, 158, 11, 0.5)",
                      }}
                    >
                      {Math.max(1, adSkipOffsetSec - adElapsedSec)}s
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Bottom Running Progress Strip */}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/10 z-20">
              <div
                className="h-full bg-gradient-to-r from-purple-500 to-amber-400 transition-all duration-1000 ease-linear"
                style={{
                  width: `${Math.max(0, Math.min(100, (adElapsedSec / Math.max(1, adDurationSec)) * 100))}%`,
                }}
              />
            </div>
          </div>
        ) : null}

      {/* -------------------- MAIN VIDEO ELEMENT (NO POSTER INSIDE PLAYER) -------------------- */}
      <video
        ref={videoRef}
        playsInline
        controlsList="nodownload noremoteplayback"
        disablePictureInPicture={!isSubscribed}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onClick={togglePlay}
        onDoubleClick={toggleFullscreen}
        className="h-full w-full object-contain cursor-pointer bg-black"
      >
        {playback.subtitles?.map((s) => (
          <track key={s.id} kind="subtitles" src={s.url} srcLang={s.language} label={s.label} default={s.isDefault} />
        ))}
      </video>

      {/* -------------------- UPCOMING COMMERCIAL BREAK COUNTDOWN (TUBI AVOD) -------------------- */}
      {approachingCue !== null && cueCountdown > 0 && !showingAd && (
        <div className="absolute top-5 right-5 z-25 flex items-center gap-2 rounded-full border border-amber-400/60 bg-black/90 px-3.5 py-1.5 text-xs font-bold text-white shadow-2xl backdrop-blur-md">
          <Clock size={14} className="text-amber-400" />
          <span>Commercial break in <span className="text-amber-300 font-black">{cueCountdown}s</span></span>
        </div>
      )}

      {/* -------------------- PAUSE-SCREEN ADVERTISEMENT (TUBI AVOD - ZERO OVERLAP WITH TOP/BOTTOM BARS) -------------------- */}
      {!isPlaying && !showingAd && !isBuffering && !hasError && currentTime > 3 && (
        <div
          onClick={togglePlay}
          className="absolute inset-x-3 top-14 bottom-20 z-15 flex items-center justify-center cursor-pointer animate-fade-in select-none"
        >
          {/* Center Card - Pause Ad & QR Code (strictly bounded between top header and bottom scrubber) */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-white/15 bg-gradient-to-br from-[#181b20]/95 via-[#12161b]/95 to-[#0c1014]/95 p-4 sm:p-5 shadow-2xl text-white backdrop-blur-xl"
          >
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="inline-block rounded-md bg-amber-500/20 border border-amber-500/40 px-2 py-0.5 text-[10px] font-black uppercase text-amber-300 tracking-wider">
                    Stream Paused
                  </span>
                  <span className="text-[10px] font-semibold text-white/50 truncate">
                    Sponsored
                  </span>
                </div>
                <h3 className="mt-1.5 truncate text-base font-black tracking-tight text-white sm:text-lg">
                  {promotedTitle?.name || "FamilyFlix Free Streaming"}
                </h3>
                <p className="mt-0.5 text-xs text-white/70 line-clamp-1">
                  {promotedTitle?.tagline || "Free, unlimited streaming powered by DemureGram."}
                </p>
                <div className="mt-3 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="button-watch-now text-xs py-1.5 px-3.5 shadow-md font-bold"
                  >
                    Resume Playback
                  </button>
                  {vastClickThrough && (
                    <a
                      href={vastClickThrough}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-amber-300 hover:text-amber-200 underline font-semibold whitespace-nowrap"
                    >
                      <span>Learn More</span>
                      <ExternalLink size={12} />
                    </a>
                  )}
                </div>
              </div>

              {/* QR Code (desktop/tablet only) */}
              <div className="hidden md:flex flex-col items-center shrink-0 rounded-xl bg-white p-1.5 text-center shadow-lg">
                <img
                  src={`https://api.qrserver.com/v1/create-qr-code/?size=76x76&data=${encodeURIComponent(vastClickThrough || "https://familyflix.demuregram.org")}`}
                  alt="Sponsor QR Code"
                  className="size-16 rounded-md"
                />
                <span className="mt-0.5 text-[8px] font-bold text-black uppercase tracking-wider">
                  Scan on Phone
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* -------------------- OVERLAY TOP HEADER & WATERMARK (ZERO OVERLAP) -------------------- */}
      {!showingAd && !isBuffering && (
        <div
          className="pointer-events-none absolute inset-x-0 top-0 z-15 flex items-center justify-between gap-3 p-3.5 sm:p-5 bg-gradient-to-b from-black/85 via-black/40 to-transparent"
        >
          {/* Title on Left (fades out when controls hide) */}
          <div
            className={cn(
              "min-w-0 flex-1 transition-opacity duration-300",
              controlsVisible || !isPlaying ? "opacity-100" : "opacity-0"
            )}
          >
            <p className="truncate text-sm font-bold text-white drop-shadow sm:text-base">
              {titleName}
            </p>
            {episodeLabel ? (
              <p className="truncate text-xs font-medium text-white/70">{episodeLabel}</p>
            ) : null}
          </div>

          {/* Brand Watermark on Right - appears on hover, disappears when hover fades */}
          {watermarkEnabled && (
            <div
              className={cn(
                "shrink-0 select-none transition-all duration-300 pointer-events-none",
                controlsVisible || !isPlaying ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-1 pointer-events-none"
              )}
              aria-hidden="true"
              data-testid="player-watermark-familyflix"
            >
              <div className="flex items-center gap-1.5 rounded-lg bg-[#101411]/85 px-2.5 py-1 backdrop-blur-md border border-[#8EE000]/35 shadow-[0_6px_16px_rgba(0,0,0,0.75)]">
                <span className="flex size-4 items-center justify-center rounded-sm bg-[#161b17] border border-[#8EE000]/45 shadow-sm text-white">
                  <BrandLogo className="size-3 text-white" />
                </span>
                <span className="font-extrabold tracking-tight text-[11px] sm:text-xs text-white">
                  {watermarkBrand === "FamilyFlix" ? (
                    <>Family<span className="text-[#8EE000]">Flix</span></>
                  ) : (
                    watermarkBrand
                  )}
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* -------------------- INSTAGRAM-STYLE CENTER PULSE -------------------- */}
      {pulseIcon ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
          <div className="grid size-20 place-items-center rounded-full bg-black/60 text-white backdrop-blur-md transition-all duration-300 scale-110 animate-fade-out shadow-2xl">
            {pulseIcon === "play" ? (
              <Play className="ml-1 size-9 fill-current" />
            ) : (
              <Pause className="size-9 fill-current" />
            )}
          </div>
        </div>
      ) : null}

      {/* -------------------- BUFFERING SPINNER ("Loading presentation...") -------------------- */}
      {isBuffering && !showingAd && !hasError ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-black/60 backdrop-blur-xs select-none">
          <Loader2 className="size-8 sm:size-9 animate-spin text-purple-400" />
          <span className="text-[11px] sm:text-xs font-semibold tracking-wider text-white/90 uppercase">Loading presentation...</span>
        </div>
      ) : null}

      {/* -------------------- ON-SCREEN NOTICE TOAST (e.g. Subtitles / Audio) -------------------- */}
      {noticeText ? (
        <div className="pointer-events-none absolute top-16 left-1/2 -translate-x-1/2 z-30 animate-fade-in">
          <div className="rounded-full bg-black/85 px-4 py-1.5 text-xs font-semibold text-white shadow-xl border border-white/15 backdrop-blur-md">
            {noticeText}
          </div>
        </div>
      ) : null}

      {/* -------------------- TUBI-STYLE RESUME PILL (MICRO COMPACT, ZERO OVERLAP) -------------------- */}
      {showResumeBanner && !showingAd && !isBuffering && resumedPosition >= 15 ? (
        <div
          className="absolute bottom-16 sm:bottom-18 left-3 sm:left-4 z-30 animate-fade-in pointer-events-auto"
          data-testid="player-resume-card"
        >
          <div className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-[#0e081c]/95 px-2 py-0.5 shadow-xl backdrop-blur-xl text-white">
            <span className="flex items-center gap-1 text-[10px] font-bold tracking-tight">
              <Play size={9} className="fill-amber-400 text-amber-400 shrink-0" />
              <span>Resume at <span className="font-mono font-extrabold text-amber-300">{formatTime(resumedPosition)}</span></span>
            </span>

            <button
              type="button"
              onClick={() => setShowResumeBanner(false)}
              className="inline-flex items-center justify-center rounded-full bg-white px-2 py-0.5 text-[9px] font-black uppercase tracking-wider text-black shadow-xs hover:bg-white/90 active:scale-95 transition"
              style={{ color: "#000000" }}
              data-testid="button-resume-continue"
            >
              Resume
            </button>

            <button
              type="button"
              onClick={handleStartFromBeginning}
              className="inline-flex items-center justify-center gap-0.5 rounded-full border border-white/15 bg-white/10 px-1.5 py-0.5 text-[9px] font-semibold text-white/80 hover:bg-white/20 hover:text-white active:scale-95 transition"
              data-testid="button-resume-start-over"
            >
              <RotateCcw size={9} />
              <span>Start Over</span>
            </button>

            <button
              type="button"
              onClick={() => setShowResumeBanner(false)}
              className="rounded-full p-0.5 text-white/40 hover:bg-white/15 hover:text-white transition"
              aria-label="Dismiss resume prompt"
            >
              <X size={10} />
            </button>
          </div>
        </div>
      ) : null}

      {/* -------------------- ERROR OVERLAY -------------------- */}
      {hasError && !showingAd ? (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-black/90 p-6 text-center">
          <p className="text-base font-bold text-white">
            Stream Unavailable or Timed Out
          </p>
          <p className="max-w-md text-xs leading-relaxed text-white/65">
            {streamErrorDetail ? (
              <>
                {streamErrorDetail}{" "}
                <span className="block mt-1.5 text-white/50">
                  Stream origin: <span className="font-mono text-white/85">{gatewayOriginUrl}</span>
                </span>
              </>
            ) : (
              <>
                No media bytes arrived from the stream peers in time via{" "}
                <span className="font-mono text-white/85">{gatewayOriginUrl}</span>. Click Retry Stream or try another title.
              </>
            )}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => {
                const video = videoRef.current;
                if (video) {
                  setHasError(false);
                  setStreamErrorDetail(null);
                  setIsBuffering(true);
                  video.load();
                  video.play().catch(() => {});
                }
              }}
              className="rounded-full bg-white px-6 py-2.5 text-xs font-bold uppercase tracking-wider text-black transition hover:bg-white/90 shadow-xl"
              style={{ color: "#000000" }}
            >
              Retry Stream
            </button>
          </div>
        </div>
      ) : null}

      {/* -------------------- OVERLAY BOTTOM CONTROLS -------------------- */}
      <div
        className={cn(
          "absolute inset-x-0 bottom-0 z-20 flex flex-col justify-end p-3 bg-gradient-to-t from-black/95 via-black/60 to-transparent transition-opacity duration-300 sm:p-5",
          (controlsVisible || !isPlaying) && !(isBuffering && currentTime < 1)
            ? "opacity-100"
            : "opacity-0 pointer-events-none"
        )}
      >
        {/* Scrubber Bar Container with Live Frame Preview (Tubi Style - 50% Compact) */}
        <div className="relative w-full">
          {/* Floating Live Video Thumbnail Preview (50% Smaller) */}
          <div
            className={cn(
              "pointer-events-none absolute bottom-8 sm:bottom-9 z-40 -translate-x-1/2 transition-all duration-100 ease-out",
              (isHoveringTimeline || isScrubbing) && duration > 0
                ? "opacity-100 scale-100 translate-y-0"
                : "opacity-0 scale-95 translate-y-1 pointer-events-none invisible"
            )}
            style={{ left: `${Math.max(6, Math.min(hoverPercent, 94))}%` }}
            data-testid="timeline-preview-card"
          >
            {/* Micro 50% Preview Box */}
            <div className="relative aspect-video w-[72px] sm:w-[84px] overflow-hidden rounded-md border border-purple-500/60 bg-black shadow-[0_8px_20px_rgba(0,0,0,0.95)] ring-1 ring-black">
              {/* Fallback Artwork Image */}
              <img
                src={playback.posterUrl || promotedTitle?.backdropUrl || "https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=600&q=70"}
                alt="Frame preview fallback"
                className="absolute inset-0 h-full w-full object-cover opacity-35"
              />

              {/* Secondary Preview Video Element Rendering The Live Frame */}
              <video
                ref={previewVideoRef}
                muted
                playsInline
                preload="none"
                className="relative z-10 h-full w-full object-cover"
              />

              {/* Tubi Micro Timestamp Badge Overlay */}
              <div className="absolute inset-x-0 bottom-1 z-20 flex justify-center">
                <span className="rounded bg-black/90 px-1 py-0.2 text-[9px] font-mono font-bold text-white shadow-xs border border-white/20 tabular-nums scale-95 leading-none">
                  {formatTime(hoverTime)}
                </span>
              </div>
            </div>

            {/* Micro Triangle Caret Pointer to Scrubber Bar */}
            <div className="mx-auto w-0 h-0 border-x-3.5 border-x-transparent border-t-3.5 border-t-purple-500/80 -mt-0.5 drop-shadow-xs" />
          </div>

          {/* Interactive Timeline Track */}
          <div
            ref={timelineRef}
            onPointerDown={handleTimelinePointerDown}
            onPointerMove={handleTimelinePointerMove}
            onPointerUp={handleTimelinePointerUp}
            onPointerCancel={handleTimelinePointerUp}
            onPointerEnter={() => setIsHoveringTimeline(true)}
            onPointerLeave={() => {
              if (!isScrubbing) setIsHoveringTimeline(false);
            }}
            className="group/scrub relative flex h-7 w-full cursor-pointer items-center touch-none select-none"
            data-testid="player-timeline-scrubber"
          >
            {/* Background Base Track */}
            <div className="h-1.5 w-full rounded-full bg-white/20 transition-all duration-200 group-hover/scrub:h-2.5">
              {/* Buffered Track */}
              <div
                className="h-full rounded-full bg-white/35"
                style={{ width: `${bufferedPercent}%` }}
              />
            </div>

            {/* Hover Ghost Track */}
            {isHoveringTimeline && (
              <div
                className="pointer-events-none absolute left-0 h-1.5 rounded-full bg-white/25 transition-all group-hover/scrub:h-2.5"
                style={{ width: `${hoverPercent}%` }}
              />
            )}

            {/* Played Progress Track */}
            <div
              className="absolute left-0 h-1.5 rounded-full bg-gradient-to-r from-purple-600 via-purple-500 to-amber-400 transition-all duration-150 group-hover/scrub:h-2.5"
              style={{ width: `${isScrubbing ? hoverPercent : playedPercent}%` }}
            />

            {/* Tubi Mid-Roll Ad Break Cue Markers */}
            {!hasAdFree && vastAdTiming !== "pre-roll" && duration > 0 && cuePoints.map((cp) => {
              if (cp.timestampSeconds <= 0 || cp.timestampSeconds >= duration - 15) return null;
              const pct = (cp.timestampSeconds / duration) * 100;
              const passed = triggeredCuesRef.current.has(cp.timestampSeconds) || currentTime > cp.timestampSeconds + 2;
              return (
                <div
                  key={cp.timestampSeconds}
                  title={`${cp.label} (${formatTime(cp.timestampSeconds)})`}
                  className={cn(
                    "pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[3px] h-2.5 rounded-full transition-all group-hover/scrub:h-3.5",
                    passed ? "bg-amber-300/40" : "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.9)]"
                  )}
                  style={{ left: `${pct}%` }}
                />
              );
            })}

            {/* Scrubber Knob */}
            <div
              className={cn(
                "absolute size-3.5 -translate-x-1/2 rounded-full bg-white shadow-[0_0_12px_rgba(255,255,255,0.9)] border-2 border-purple-500 transition-transform",
                isScrubbing || isHoveringTimeline ? "scale-125" : "scale-0 group-hover/scrub:scale-100"
              )}
              style={{ left: `${isScrubbing ? hoverPercent : playedPercent}%` }}
            />
          </div>
        </div>

        {/* Control Buttons Row - Flex nowrap so buttons and timestamps never stack or wrap */}
        <div className="mt-2 flex items-center justify-between gap-2 overflow-hidden flex-nowrap">
          <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 shrink-0">
            {/* Play/Pause */}
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? "Pause" : "Play"}
              className="grid size-8 sm:size-9 place-items-center rounded-full text-white transition hover:bg-white/15 active:scale-95 shrink-0"
            >
              {isPlaying ? (
                <Pause className="size-4 sm:size-5 fill-current" />
              ) : (
                <Play className="ml-0.5 size-4 sm:size-5 fill-current" />
              )}
            </button>

            {/* Rewind 10s */}
            <button
              type="button"
              onClick={() => skipSeconds(-10)}
              aria-label="Rewind 10 seconds"
              className="grid size-8 sm:size-9 place-items-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white active:scale-95 shrink-0"
            >
              <RotateCcw className="size-3.5 sm:size-4" />
            </button>

            {/* Forward 10s */}
            <button
              type="button"
              onClick={() => skipSeconds(10)}
              aria-label="Fast forward 10 seconds"
              className="grid size-8 sm:size-9 place-items-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white active:scale-95 shrink-0"
            >
              <RotateCw className="size-3.5 sm:size-4" />
            </button>

            {/* Volume / Mute */}
            <div className="group/vol flex items-center gap-1 sm:gap-1.5 shrink-0">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={isMuted ? "Unmute" : "Mute"}
                className="grid size-8 sm:size-9 place-items-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white"
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="size-3.5 sm:size-4" />
                ) : (
                  <Volume2 className="size-3.5 sm:size-4" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={handleVolumeChange}
                aria-label="Volume slider"
                className="hidden sm:block h-1 w-14 cursor-pointer accent-purple-400 opacity-60 transition group-hover/vol:opacity-100 sm:w-16 md:w-20"
              />
            </div>

            {/* Time Stamp */}
            <span className="text-[11px] sm:text-xs font-mono font-medium tabular-nums text-white/70 whitespace-nowrap shrink-0">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
          </div>

          <div className="flex items-center gap-1 sm:gap-2 shrink-0">
            {/* Audio & Subtitles Selector (Tubi Style) */}
            <div className="relative">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowSettings(!showSettings);
                }}
                aria-label="Audio and Subtitles settings"
                className={cn(
                  "grid size-8 sm:size-9 place-items-center rounded-full transition active:scale-95 shrink-0",
                  showSettings || subtitleTrack !== "Off"
                    ? "bg-purple-600/90 text-white shadow-md ring-1 ring-purple-400/50"
                    : "text-white/80 hover:bg-white/15 hover:text-white"
                )}
                data-testid="button-audio-subtitles"
              >
                <Subtitles className="size-3.5 sm:size-4" />
              </button>

              {/* Tubi Audio & Subtitles Popover */}
              {showSettings && (
                <div
                  className="absolute bottom-12 right-0 z-50 w-72 max-w-[calc(100vw-24px)] max-h-72 overflow-y-auto rounded-2xl border border-white/20 bg-[#12161b]/95 p-4 shadow-2xl backdrop-blur-2xl text-white animate-fade-in"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center justify-between pb-2.5 border-b border-white/10">
                    <div className="flex items-center gap-2">
                      <Subtitles className="size-4 text-purple-400" />
                      <span className="text-xs font-bold uppercase tracking-wider text-white">
                        Audio & Subtitles
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowSettings(false)}
                      className="rounded p-1 text-white/50 hover:bg-white/10 hover:text-white"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>

                  <div className="mt-3 space-y-3 text-xs">
                    {/* Audio Language */}
                    <div>
                      <span className="block text-[10px] font-bold uppercase tracking-wider text-purple-300 mb-1.5">
                        Audio Language (Default: English)
                      </span>
                      <div className="space-y-1">
                        {[
                          { id: "English (Original)", label: "English (Original) — Default" },
                          { id: "English (Audio Description)", label: "English (Audio Description)" },
                          { id: "Spanish (Español)", label: "Spanish (Español)" },
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              setAudioTrack(opt.id);
                              triggerNotice(`Audio: ${opt.id}`);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition",
                              audioTrack === opt.id
                                ? "bg-purple-600/30 text-white font-semibold ring-1 ring-purple-500/50"
                                : "text-white/70 hover:bg-white/[0.06] hover:text-white"
                            )}
                          >
                            <span className="truncate">{opt.label}</span>
                            {audioTrack === opt.id ? <Check className="size-3.5 text-purple-400 shrink-0" /> : null}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Subtitles / CC */}
                    <div className="pt-2 border-t border-white/10">
                      <span className="block text-[10px] font-bold uppercase tracking-wider text-purple-300 mb-1.5">
                        Subtitles / Closed Captions
                      </span>
                      <div className="space-y-1">
                        {[
                          { id: "Off", label: "Off" },
                          { id: "English [CC]", label: "English [CC]" },
                          { id: "Spanish (Español)", label: "Spanish (Español)" },
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => {
                              setSubtitleTrack(opt.id);
                              handleSubtitleChange(opt.id);
                              triggerNotice(opt.id === "Off" ? "Subtitles: Off" : `Subtitles: ${opt.id}`);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition",
                              subtitleTrack === opt.id
                                ? "bg-purple-600/30 text-white font-semibold ring-1 ring-purple-500/50"
                                : "text-white/70 hover:bg-white/[0.06] hover:text-white"
                            )}
                          >
                            <span>{opt.label}</span>
                            {subtitleTrack === opt.id ? <Check className="size-3.5 text-purple-400 shrink-0" /> : null}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Quality Selector (Uncapped for VIP) */}
                    <div className="pt-2 border-t border-white/10">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-purple-300">
                          Video Quality
                        </span>
                        {isSubscribed ? (
                          <span className="rounded bg-amber-400/20 px-1 py-0.5 text-[9px] font-bold text-amber-300">
                            UNLIMITED 4K
                          </span>
                        ) : (
                          <span className="text-[9px] text-white/50">720p Standard Cap</span>
                        )}
                      </div>
                      <div className="space-y-1">
                        {[
                          { id: "Auto (Adaptive)", label: "Auto (Standard HD)", premium: false },
                          { id: "720p HD", label: "720p HD (Free Tier Max)", premium: false },
                          { id: "1080p Full HD (Uncapped)", label: "1080p Full HD (VIP)", premium: true },
                          { id: "4K Ultra HD (VIP)", label: "4K Ultra HD (VIP Master)", premium: true },
                        ].map((opt) => {
                          const locked = opt.premium && !isSubscribed;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              onClick={() => {
                                if (locked) {
                                  openSubscriptionModal();
                                  return;
                                }
                                setQuality(opt.id);
                                triggerNotice(`Video Quality: ${opt.id}`);
                              }}
                              className={cn(
                                "flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition",
                                quality === opt.id
                                  ? "bg-purple-600/30 text-white font-semibold ring-1 ring-purple-500/50"
                                  : locked
                                  ? "text-white/50 hover:bg-amber-400/10 hover:text-amber-200"
                                  : "text-white/70 hover:bg-white/[0.06] hover:text-white"
                              )}
                            >
                              <span className="flex items-center gap-1.5">
                                {opt.label}
                              </span>
                              {locked ? (
                                <span className="inline-flex items-center gap-1 rounded bg-amber-400/20 px-1.5 py-0.5 text-[9px] font-black text-amber-300">
                                  <Lock className="size-2.5" /> VIP
                                </span>
                              ) : quality === opt.id ? (
                                <Check className="size-3.5 text-purple-400 shrink-0" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Save to Device (Offline Download - Paid Plan Only) */}
            <button
              type="button"
              onClick={async () => {
                if (!isSubscribed) {
                  openSubscriptionModal();
                  return;
                }
                const slugCandidate =
                  playback.url.split("/").pop() || titleName.toLowerCase().replace(/\s+/g, "-");
                if (isDownloaded(slugCandidate)) {
                  triggerNotice("Already saved to device for offline streaming!");
                  return;
                }
                setIsSavingOffline(true);
                await saveToDevice({
                  slug: slugCandidate,
                  name: titleName,
                  posterUrl: playback.posterUrl || undefined,
                  episodeName: episodeLabel,
                });
                setTimeout(() => {
                  setIsSavingOffline(false);
                  triggerNotice("Saved to Device! Available offline.");
                }, 900);
              }}
              aria-label={isSubscribed ? "Save to Device" : "Offline Downloads Disabled (Upgrade Required)"}
              className={cn(
                "relative grid size-9 sm:size-10 place-items-center rounded-full transition active:scale-95",
                !isSubscribed
                  ? "text-white/45 hover:bg-amber-400/15 hover:text-amber-300"
                  : isSavingOffline
                  ? "bg-purple-600 text-white animate-pulse"
                  : "text-white/80 hover:bg-white/15 hover:text-white"
              )}
              title={
                isSubscribed
                  ? "Save to Device for Offline Playback"
                  : "Offline Downloads Disabled on Free Plan — Click to Upgrade"
              }
            >
              <Download className={cn("size-4", isSavingOffline && "animate-bounce")} />
              {!isSubscribed && (
                <Lock className="absolute bottom-1 right-1 size-2.5 text-amber-400" />
              )}
            </button>

            {/* Fullscreen Button */}
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
              className="grid size-9 place-items-center rounded-full text-white/80 transition hover:bg-white/15 hover:text-white active:scale-95 sm:size-10"
            >
              {isFullscreen ? (
                <Minimize className="size-5" />
              ) : (
                <Maximize className="size-5" />
              )}
            </button>
          </div>
        </div>
      </div>
      </div>

      {/* Dedicated Non-Overlapping Sponsor Presentation Bar (outside video canvas) */}
      {showingAd ? (
        <div
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0d1015] px-4 py-3 shadow-lg"
          data-testid="sponsor-presentation-bar"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded bg-amber-400/15 border border-amber-400/30 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-amber-300">
                <Sparkles className="size-3 text-amber-300" />
                Sponsored Presentation
              </span>
              {adSponsorName ? (
                <span className="text-[11px] font-semibold text-zinc-400 truncate">
                  {adSponsorName}
                </span>
              ) : null}
            </div>
            <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2 min-w-0">
              <h3 className="truncate text-sm font-bold text-zinc-100">
                {displaySponsorTitle}
              </h3>
              <p className="truncate text-xs text-zinc-400">
                {displaySponsorTagline}
              </p>
            </div>
          </div>

          <a
            href={sponsorHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black px-3.5 py-2 text-xs font-extrabold transition shadow-sm"
            data-testid="link-visit-sponsor"
          >
            <span>Visit Sponsor</span>
            <ExternalLink size={13} strokeWidth={2.5} />
          </a>
        </div>
      ) : null}

      {/* Live AVOD Ad-Break Status Caption */}
      <p className="text-center text-[11px] text-white/45" data-testid="player-ad-status-caption">
        {hasAdFree ? (
          "FamilyFlix VIP · Ad-Free playback active."
        ) : showingAd ? (
          adBreakKind === "midroll" ? (
            <>
              Commercial break{activeBreakInfo ? ` (${activeBreakInfo.index} of ${activeBreakInfo.total})` : ""} · Resuming at {formatTime(activeBreakInfo?.resumeAt ?? currentTime)} · {adRemaining}s remaining. Ads keep FamilyFlix 100% free.
            </>
          ) : (
            <>Your title starts after a short ad break ({adRemaining}s remaining). Ads keep FamilyFlix 100% free.</>
          )
        ) : (() => {
          const remainingCues =
            vastAdTiming !== "pre-roll"
              ? cuePoints.filter(
                  (cp) =>
                    cp.timestampSeconds > currentTime &&
                    !triggeredCuesRef.current.has(cp.timestampSeconds) &&
                    (duration <= 0 || cp.timestampSeconds < duration - 15)
                )
              : [];
          const nextCue = remainingCues[0];
          if (nextCue) {
            return `Next commercial break at ${formatTime(nextCue.timestampSeconds)} · ${remainingCues.length} scheduled break${remainingCues.length === 1 ? "" : "s"} remaining. Ads keep FamilyFlix 100% free.`;
          }
          return "Streaming free on FamilyFlix. Ads keep FamilyFlix 100% free.";
        })()}
      </p>
    </div>
  );
}
