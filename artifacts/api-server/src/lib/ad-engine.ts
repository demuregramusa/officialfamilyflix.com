import { db, adCampaigns, adCreatives, adCuePoints, adEvents, adFrequencyLogs, movies, seriesEpisodes } from "@workspace/db";
import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { logger } from "./logger";
import { createHash } from "crypto";
import { getMonetizationConfig } from "./monetization";

export interface AdDecisionParams {
  placement: "preroll" | "midroll" | "pause" | "interactive";
  titleSlug?: string;
  episodeId?: string;
  sessionId: string;
  currentTime?: number;
  deviceType?: string;
  genre?: string;
  minAds?: number;
  maxAds?: number;
}

export interface AdItem {
  id: string;
  campaignId: string;
  creativeId: string;
  advertiserName: string;
  title: string;
  creativeType: "video" | "image" | "vast_tag" | "interactive_qr";
  mediaUrl: string | null;
  vastTagUrl: string | null;
  durationSeconds: number;
  isSkippable: boolean;
  skipOffsetSeconds: number;
  clickThroughUrl: string | null;
  qrCodeUrl: string | null;
  callToActionText: string;
  sponsorBadgeText: string;
  companionBannerUrl: string | null;
  trackingUrls: {
    start: string;
    firstQuartile: string;
    midpoint: string;
    thirdQuartile: string;
    complete: string;
    click: string;
    skip: string;
  };
}

export interface AdPod {
  podId: string;
  placement: "preroll" | "midroll" | "pause" | "interactive";
  cuePointSeconds?: number;
  totalDurationSeconds: number;
  maxAds: number;
  ads: AdItem[];
}

export interface CuePointItem {
  timestampSeconds: number;
  formattedTime: string;
  cueType: string;
  label: string;
  podMaxAds: number;
  podMaxDurationSeconds: number;
}

function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, "0")}:${rem.toString().padStart(2, "0")}`;
  }
  return `${m}:${rem.toString().padStart(2, "0")}`;
}

function stripCdata(raw: string): string {
  return raw.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
}

interface ResolvedVastCreative {
  mediaUrl?: string;
  durationSeconds?: number;
  clickThroughUrl?: string;
  title?: string;
  advertiserName?: string;
}

function parseAllVastAdsFromXml(xml: string): ResolvedVastCreative[] {
  if (!xml || !xml.includes("<VAST")) return [];
  const adBlocks = [...xml.matchAll(/<Ad\b[^>]*>([\s\S]*?)<\/Ad>/gi)];
  const blocks = adBlocks.length > 0 ? adBlocks.map((m) => m[1]) : [xml];
  const results: ResolvedVastCreative[] = [];

  for (const block of blocks) {
    const mediaMatches = [...block.matchAll(/<MediaFile[^>]*>([\s\S]*?)<\/MediaFile>/gi)];
    const mp4Match =
      mediaMatches.find((m) => /video\/mp4/i.test(m[0])) || mediaMatches[0];
    const mediaUrl = mp4Match ? stripCdata(mp4Match[1]) : undefined;
    if (!mediaUrl || !/^https?:\/\//i.test(mediaUrl)) continue;

    let durationSeconds: number | undefined;
    const durMatch = block.match(/<Duration>([\s\S]*?)<\/Duration>/i);
    if (durMatch) {
      const parts = stripCdata(durMatch[1]).split(":").map(Number);
      if (parts.length === 3 && parts.every(Number.isFinite)) {
        durationSeconds = Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
      }
    }

    const clickMatch = block.match(/<ClickThrough[^>]*>([\s\S]*?)<\/ClickThrough>/i);
    const titleMatch = block.match(/<AdTitle[^>]*>([\s\S]*?)<\/AdTitle>/i);
    const advMatch = block.match(/<Advertiser[^>]*>([\s\S]*?)<\/Advertiser>/i);

    results.push({
      mediaUrl,
      durationSeconds:
        durationSeconds && durationSeconds > 0
          ? Math.min(60, Math.max(6, durationSeconds))
          : undefined,
      clickThroughUrl: clickMatch ? stripCdata(clickMatch[1]) : undefined,
      title: titleMatch ? stripCdata(titleMatch[1]) : undefined,
      advertiserName: advMatch ? stripCdata(advMatch[1]) : undefined,
    });
  }

  return results;
}

async function resolveVastTagServerSide(vastUrl: string): Promise<ResolvedVastCreative | null> {
  try {
    const res = await fetch(vastUrl, {
      headers: { Accept: "application/xml, text/xml, */*" },
      signal: AbortSignal.timeout(2600),
    });
    if (!res.ok) return null;
    const xml = await res.text();
    const parsed = parseAllVastAdsFromXml(xml);
    return parsed[0] || null;
  } catch {
    return null;
  }
}

async function resolveVastPodServerSide(
  vastUrl: string,
  desiredCount: number
): Promise<ResolvedVastCreative[]> {
  try {
    const res = await fetch(vastUrl, {
      headers: { Accept: "application/xml, text/xml, */*" },
      signal: AbortSignal.timeout(2600),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const collected = parseAllVastAdsFromXml(xml);
    const seenUrls = new Set(collected.map((c) => c.mediaUrl).filter(Boolean));

    // If VAST returned a single spot and pod needs more, request up to desiredCount in parallel
    const remainingCalls = Math.min(3, Math.max(0, desiredCount - collected.length));
    if (remainingCalls > 0) {
      const extra = await Promise.all(
        Array.from({ length: remainingCalls }, () => resolveVastTagServerSide(vastUrl))
      );
      for (const item of extra) {
        if (item?.mediaUrl && !seenUrls.has(item.mediaUrl)) {
          seenUrls.add(item.mediaUrl);
          collected.push(item);
        }
      }
    }
    return collected.slice(0, desiredCount);
  } catch {
    return [];
  }
}

const HOUSE_POD_BACKFILL_SPOTS = [
  {
    creativeSuffix: "house-vip-4k",
    advertiserName: "FamilyFlix™ VIP Ad-Free 4K",
    title: "Go Ad-Free in 4K Ultra HD",
    durationSeconds: 15,
    clickThroughUrl: "https://familyflix.demuregram.org/pricing",
    callToActionText: "Upgrade to Ad-Free",
    sponsorBadgeText: "FamilyFlix VIP · Skip Every Commercial Break",
  },
  {
    creativeSuffix: "house-demure-one",
    advertiserName: "Demure Platforms Inc.",
    title: "DemureGram™ — Streaming, AI & Social Ecosystem",
    durationSeconds: 15,
    clickThroughUrl: "https://demuregram.org/",
    callToActionText: "Explore DemureGram",
    sponsorBadgeText: "Powered by Demure Platforms Inc.",
  },
  {
    creativeSuffix: "house-chatdpi",
    advertiserName: "ChatDPI™ AI Concierge",
    title: "Discover Movies & Series With ChatDPI AI",
    durationSeconds: 15,
    clickThroughUrl: "https://chat.demuregram.org/",
    callToActionText: "Try ChatDPI AI",
    sponsorBadgeText: "ChatDPI™ · Intelligent Entertainment Search",
  },
  {
    creativeSuffix: "house-platform-sync",
    advertiserName: "Demure Platform & Sync",
    title: "Sync Watch Progress & Offline Downloads Across Devices",
    durationSeconds: 15,
    clickThroughUrl: "https://platform.demuregram.org/",
    callToActionText: "Learn More",
    sponsorBadgeText: "Demure Platform & Sync · Cloud Continuity",
  },
  {
    creativeSuffix: "house-brinn-mobile",
    advertiserName: "BRiNn™ Mobile",
    title: "Stream Everywhere With BRiNn Wireless & eSIM",
    durationSeconds: 15,
    clickThroughUrl: "https://brinn.demuregram.org/",
    callToActionText: "See BRiNn Plans",
    sponsorBadgeText: "BRiNn™ Mobile by DemureGram™",
  },
];

function fillAdPodToTarget(
  ads: AdItem[],
  placement: "preroll" | "midroll" | "pause" | "interactive",
  sessionId: string,
  targetMinAds: number,
  targetMaxAds: number,
  maxPodDuration: number,
  defaultVast?: string | null,
  seedOffset = 0
): AdItem[] {
  if (placement === "pause" || placement === "interactive") return ads;
  const result = [...ads];
  let currentDuration = result.reduce((sum, a) => sum + (a.durationSeconds || 0), 0);
  const desiredCount = Math.min(targetMaxAds, Math.max(targetMinAds, result.length));
  const dummyCampaignId = "00000000-0000-0000-0000-000000000001";

  let idx = 0;
  while (result.length < desiredCount && idx < HOUSE_POD_BACKFILL_SPOTS.length * 2) {
    const template = HOUSE_POD_BACKFILL_SPOTS[(idx + seedOffset) % HOUSE_POD_BACKFILL_SPOTS.length];
    idx += 1;

    const alreadyInPod = result.some(
      (existing) => existing.advertiserName.toLowerCase() === template.advertiserName.toLowerCase()
    );
    if (alreadyInPod && result.length < desiredCount && idx < HOUSE_POD_BACKFILL_SPOTS.length) {
      continue;
    }

    const dur = template.durationSeconds;
    if (currentDuration + dur > maxPodDuration && result.length >= targetMinAds) {
      break;
    }

    const creativeId = `00000000-0000-0000-0000-${String(100 + idx).padStart(12, "0")}`;
    const isMidroll = placement === "midroll";
    result.push({
      id: `${template.creativeSuffix}-${result.length + 1}`,
      campaignId: dummyCampaignId,
      creativeId,
      advertiserName: template.advertiserName,
      title: template.title,
      creativeType: "image",
      mediaUrl: null,
      vastTagUrl: defaultVast || null,
      durationSeconds: dur,
      isSkippable: !isMidroll,
      skipOffsetSeconds: isMidroll ? dur : Math.min(8, Math.max(5, Math.floor(dur / 2))),
      clickThroughUrl: template.clickThroughUrl,
      qrCodeUrl: `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(template.clickThroughUrl)}`,
      callToActionText: template.callToActionText,
      sponsorBadgeText: template.sponsorBadgeText,
      companionBannerUrl: null,
      trackingUrls: generateTrackingUrls(dummyCampaignId, creativeId, sessionId, placement),
    });
    currentDuration += dur;
  }

  return result;
}

export function hashClientIp(ip?: string): string {
  if (!ip) return "anonymous";
  return createHash("sha256").update(ip + "familyflix-salt-2026").digest("hex").slice(0, 16);
}

// -------------------------------------------------------------
// 1. AD DECISION ENGINE (3-5 Ad Pods per Mid-Roll Break)
// -------------------------------------------------------------
export async function getAdDecision(params: AdDecisionParams): Promise<AdPod | null> {
  const {
    placement = "preroll",
    titleSlug,
    episodeId,
    sessionId,
    deviceType = "desktop",
    genre = "*",
  } = params;

  const isMidroll = placement === "midroll";
  const targetMinAds = params.minAds ?? (isMidroll ? 3 : placement === "preroll" ? 2 : 1);
  const targetMaxAds = params.maxAds ?? (isMidroll ? 5 : placement === "preroll" ? 3 : 1);
  const desiredPodCount = isMidroll ? Math.min(targetMaxAds, Math.max(targetMinAds, 4)) : targetMinAds;
  const maxPodDuration = placement === "pause" ? 0 : isMidroll ? 120 : 60;

  try {
    // 1. Fetch eligible active campaigns
    const now = new Date();
    const activeCampaigns = await db
      .select()
      .from(adCampaigns)
      .where(
        and(
          eq(adCampaigns.status, "active"),
          or(isNull(adCampaigns.startDate), lte(adCampaigns.startDate, now)),
          or(isNull(adCampaigns.endDate), gte(adCampaigns.endDate, now))
        )
      )
      .orderBy(desc(adCampaigns.priority), desc(adCampaigns.createdAt));

    if (activeCampaigns.length === 0) {
      return getDefaultAdPod(placement, sessionId, titleSlug, episodeId, targetMinAds, desiredPodCount, maxPodDuration, params.currentTime);
    }

    // 2. Filter by placement and targeting
    const eligibleCampaigns: typeof activeCampaigns = [];
    for (const campaign of activeCampaigns) {
      const placements = (campaign.placements as string[]) || [];
      if (!placements.includes(placement) && !placements.includes("*")) continue;

      const spent = parseFloat(campaign.spent || "0");
      const budget = parseFloat(campaign.budget || "1000");
      if (budget > 0 && spent >= budget) continue;

      if (campaign.maxImpressionsTotal && campaign.totalImpressionsServed >= campaign.maxImpressionsTotal) continue;

      const [sessionCountRow] = await db
        .select({ count: sql<number>`count(*)` })
        .from(adFrequencyLogs)
        .where(
          and(
            eq(adFrequencyLogs.sessionId, sessionId),
            eq(adFrequencyLogs.campaignId, campaign.id)
          )
        );
      const sessionImpressions = Number(sessionCountRow?.count || 0);
      if (sessionImpressions >= (campaign.maxImpressionsPerSession || 5)) continue;

      eligibleCampaigns.push(campaign);
    }

    if (eligibleCampaigns.length === 0) {
      return getDefaultAdPod(placement, sessionId, titleSlug, episodeId, targetMinAds, desiredPodCount, maxPodDuration, params.currentTime);
    }

    // 3. Build 3-5 ad pod across eligible campaigns (advertiser separation first, then multi-creative fill)
    const selectedAds: AdItem[] = [];
    const usedCreativeIds = new Set<string>();
    const usedAdvertisers = new Set<string>();
    let podDuration = 0;

    // Pass 1: distinct advertisers
    for (const campaign of eligibleCampaigns) {
      if (selectedAds.length >= targetMaxAds) break;
      if (usedAdvertisers.has(campaign.advertiserName.toLowerCase())) continue;

      const creatives = await db
        .select()
        .from(adCreatives)
        .where(and(eq(adCreatives.campaignId, campaign.id), eq(adCreatives.status, "active")))
        .limit(4);

      const creative = creatives[0];
      const duration = Math.min(60, creative?.durationSeconds || (placement === "pause" ? 0 : isMidroll ? 20 : 15));

      if (podDuration + duration > maxPodDuration && selectedAds.length >= targetMinAds) continue;

      const creativeId = creative?.id || campaign.id;
      const adItem: AdItem = {
        id: creativeId,
        campaignId: campaign.id,
        creativeId,
        advertiserName: campaign.advertiserName,
        title: creative?.name || campaign.name,
        creativeType: (creative?.creativeType as any) || (campaign.vastTagUrl ? "vast_tag" : "video"),
        mediaUrl: creative?.mediaUrl || null,
        vastTagUrl: creative?.vastTagUrl || campaign.vastTagUrl || null,
        durationSeconds: duration,
        isSkippable: isMidroll ? false : (creative ? creative.isSkippable : true),
        skipOffsetSeconds: isMidroll ? duration : (creative ? creative.skipOffsetSeconds : 8),
        clickThroughUrl: creative?.clickThroughUrl || null,
        qrCodeUrl: creative?.qrCodeUrl || `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(creative?.clickThroughUrl || "https://familyflix.demuregram.org")}`,
        callToActionText: creative?.callToActionText || "Visit Sponsor",
        sponsorBadgeText: creative?.sponsorBadgeText || `${campaign.advertiserName} — Official Sponsor`,
        companionBannerUrl: creative?.companionBannerUrl || null,
        trackingUrls: generateTrackingUrls(campaign.id, creativeId, sessionId, placement),
      };

      selectedAds.push(adItem);
      usedCreativeIds.add(creativeId);
      usedAdvertisers.add(campaign.advertiserName.toLowerCase());
      podDuration += duration;

      await db.insert(adFrequencyLogs).values({
        sessionId,
        campaignId: campaign.id,
        creativeId,
        placement,
        servedAt: new Date(),
      }).catch(() => {});
    }

    // Pass 2: if pod < desiredPodCount, pull additional creatives from eligible campaigns
    if (selectedAds.length < desiredPodCount && placement !== "pause") {
      for (const campaign of eligibleCampaigns) {
        if (selectedAds.length >= desiredPodCount) break;
        const creatives = await db
          .select()
          .from(adCreatives)
          .where(and(eq(adCreatives.campaignId, campaign.id), eq(adCreatives.status, "active")))
          .limit(5);

        for (const creative of creatives) {
          if (selectedAds.length >= desiredPodCount) break;
          if (usedCreativeIds.has(creative.id)) continue;
          const duration = Math.min(60, creative.durationSeconds || (isMidroll ? 20 : 15));
          if (podDuration + duration > maxPodDuration && selectedAds.length >= targetMinAds) continue;

          selectedAds.push({
            id: creative.id,
            campaignId: campaign.id,
            creativeId: creative.id,
            advertiserName: campaign.advertiserName,
            title: creative.name || campaign.name,
            creativeType: (creative.creativeType as any) || "video",
            mediaUrl: creative.mediaUrl || null,
            vastTagUrl: creative.vastTagUrl || campaign.vastTagUrl || null,
            durationSeconds: duration,
            isSkippable: isMidroll ? false : creative.isSkippable,
            skipOffsetSeconds: isMidroll ? duration : creative.skipOffsetSeconds,
            clickThroughUrl: creative.clickThroughUrl || null,
            qrCodeUrl: creative.qrCodeUrl || `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(creative.clickThroughUrl || "https://familyflix.demuregram.org")}`,
            callToActionText: creative.callToActionText || "Visit Sponsor",
            sponsorBadgeText: creative.sponsorBadgeText || `${campaign.advertiserName} — Official Sponsor`,
            companionBannerUrl: creative.companionBannerUrl || null,
            trackingUrls: generateTrackingUrls(campaign.id, creative.id, sessionId, placement),
          });
          usedCreativeIds.add(creative.id);
          podDuration += duration;
        }
      }
    }

    if (selectedAds.length === 0) {
      return await getDefaultAdPod(placement, sessionId, titleSlug, episodeId, targetMinAds, desiredPodCount, maxPodDuration, params.currentTime);
    }

    // Enrich any campaign creative whose mediaUrl is empty by resolving its VAST XML server-side
    for (const ad of selectedAds) {
      if (!ad.mediaUrl && ad.vastTagUrl && placement !== "pause") {
        const resolved = await resolveVastTagServerSide(ad.vastTagUrl);
        if (resolved?.mediaUrl) {
          ad.mediaUrl = resolved.mediaUrl;
          if (resolved.durationSeconds) ad.durationSeconds = resolved.durationSeconds;
          if (resolved.clickThroughUrl && !ad.clickThroughUrl) ad.clickThroughUrl = resolved.clickThroughUrl;
          if (resolved.title) ad.title = resolved.title;
          if (resolved.advertiserName) ad.advertiserName = resolved.advertiserName;
        }
      }
    }

    // Guarantee minimum 3-5 ad pod size on mid-roll (2-3 on pre-roll) via partner/house backfill
    let defaultVast: string | null = null;
    try {
      const monetization = await getMonetizationConfig();
      if (monetization.vastAdTagUrl && /^https?:\/\//i.test(monetization.vastAdTagUrl)) {
        defaultVast = monetization.vastAdTagUrl;
      }
    } catch {}

    const seedOffset = params.currentTime ? Math.floor(params.currentTime / 60) : 0;
    const filledAds = fillAdPodToTarget(
      selectedAds,
      placement,
      sessionId,
      desiredPodCount,
      targetMaxAds,
      maxPodDuration,
      defaultVast,
      seedOffset
    );

    return {
      podId: `pod-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      placement,
      cuePointSeconds: params.currentTime,
      totalDurationSeconds: filledAds.reduce((sum, item) => sum + item.durationSeconds, 0),
      maxAds: filledAds.length,
      ads: filledAds,
    };
  } catch (error) {
    logger.warn({ err: error }, "Error computing ad decision, returning fallback ad pod");
    return await getDefaultAdPod(placement, sessionId, titleSlug, episodeId, targetMinAds, desiredPodCount, maxPodDuration, params.currentTime);
  }
}

// Default Fallback Ad Pod (3-5 ads on mid-roll, 2-3 on pre-roll with VAST multi-ad resolution + house backfill)
async function getDefaultAdPod(
  placement: "preroll" | "midroll" | "pause" | "interactive",
  sessionId: string,
  titleSlug?: string,
  episodeId?: string,
  targetMinAds = 3,
  desiredPodCount = 4,
  maxPodDuration = 120,
  cuePointSeconds?: number
): Promise<AdPod> {
  let defaultVast = "https://crookedagreement.com/d.mwFNzOdIGPN/vhZyGAUT/UeCmO9YubZkU/lJkPPdTmcx2/NTTcEMwnNpjJURtjNCzjYF1_MmT/A/2hOAQv";
  try {
    const monetization = await getMonetizationConfig();
    if (monetization.vastAdTagUrl && /^https?:\/\//i.test(monetization.vastAdTagUrl)) {
      defaultVast = monetization.vastAdTagUrl;
    }
  } catch {}

  const isMidroll = placement === "midroll";
  const resolvedList =
    placement === "pause" || placement === "interactive"
      ? []
      : await resolveVastPodServerSide(defaultVast, desiredPodCount);

  const dummyCampaignId = "00000000-0000-0000-0000-000000000001";
  const ads: AdItem[] = [];
  let runningDuration = 0;

  resolvedList.forEach((resolved, i) => {
    const spotDuration = resolved.durationSeconds ?? (isMidroll ? 20 : 15);
    if (runningDuration + spotDuration > maxPodDuration && ads.length >= 1) return;
    const dummyCreativeId = `00000000-0000-0000-0000-${String(i + 2).padStart(12, "0")}`;
    ads.push({
      id: `vast-spot-${i + 1}`,
      campaignId: dummyCampaignId,
      creativeId: dummyCreativeId,
      advertiserName: resolved.advertiserName || `FamilyFlix Ad Network · Partner ${i + 1}`,
      title: resolved.title || (isMidroll ? `Commercial Break · Ad ${i + 1}` : "FamilyFlix Free Streaming Sponsor"),
      creativeType: resolved.mediaUrl ? "video" : "vast_tag",
      mediaUrl: resolved.mediaUrl || null,
      vastTagUrl: defaultVast,
      durationSeconds: spotDuration,
      isSkippable: !isMidroll,
      skipOffsetSeconds: isMidroll ? spotDuration : Math.min(8, Math.max(5, Math.floor(spotDuration / 2))),
      clickThroughUrl: resolved.clickThroughUrl || "https://familyflix.demuregram.org",
      qrCodeUrl: "https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=https%3A%2F%2Ffamilyflix.demuregram.org",
      callToActionText: "Visit Sponsor",
      sponsorBadgeText: isMidroll ? "Mid-Roll Commercial Break · Free AVOD" : "FamilyFlix Free Streaming Sponsor",
      companionBannerUrl: null,
      trackingUrls: generateTrackingUrls(dummyCampaignId, dummyCreativeId, sessionId, placement),
    });
    runningDuration += spotDuration;
  });

  const seedOffset = cuePointSeconds ? Math.floor(cuePointSeconds / 60) : 0;
  const filledAds = fillAdPodToTarget(
    ads,
    placement,
    sessionId,
    placement === "pause" || placement === "interactive" ? 1 : Math.max(targetMinAds, desiredPodCount),
    isMidroll ? 5 : 3,
    maxPodDuration,
    defaultVast,
    seedOffset
  );

  // If pause/interactive and no ads resolved, include 1 pause slate
  if (filledAds.length === 0) {
    const dummyCreativeId = "00000000-0000-0000-0000-000000000002";
    filledAds.push({
      id: dummyCreativeId,
      campaignId: dummyCampaignId,
      creativeId: dummyCreativeId,
      advertiserName: "FamilyFlix Ad Network · Sponsor Partner",
      title: "FamilyFlix Free Streaming Sponsor",
      creativeType: "vast_tag",
      mediaUrl: null,
      vastTagUrl: defaultVast,
      durationSeconds: placement === "pause" ? 0 : 15,
      isSkippable: true,
      skipOffsetSeconds: 8,
      clickThroughUrl: "https://familyflix.demuregram.org",
      qrCodeUrl: "https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=https%3A%2F%2Ffamilyflix.demuregram.org",
      callToActionText: "Visit Sponsor",
      sponsorBadgeText: "FamilyFlix Free Streaming Sponsor",
      companionBannerUrl: null,
      trackingUrls: generateTrackingUrls(dummyCampaignId, dummyCreativeId, sessionId, placement),
    });
  }

  return {
    podId: `pod-default-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    placement,
    cuePointSeconds,
    totalDurationSeconds: filledAds.reduce((sum, item) => sum + item.durationSeconds, 0),
    maxAds: filledAds.length,
    ads: filledAds,
  };
}

function generateTrackingUrls(campaignId: string, creativeId: string, sessionId: string, placement: string) {
  const base = `/api/v1/ads/events?campaignId=${campaignId}&creativeId=${creativeId}&sessionId=${encodeURIComponent(sessionId)}&placement=${placement}`;
  return {
    start: `${base}&type=start`,
    firstQuartile: `${base}&type=first_quartile`,
    midpoint: `${base}&type=midpoint`,
    thirdQuartile: `${base}&type=third_quartile`,
    complete: `${base}&type=complete`,
    click: `${base}&type=click`,
    skip: `${base}&type=skip`,
  };
}

// -------------------------------------------------------------
// 2. COMMERCIAL CUE POINTS (MID-ROLL BREAKS)
// -------------------------------------------------------------
export async function getCuePointsForTitle(
  slug: string,
  episodeId?: string,
  durationSecondsOverride?: number
): Promise<CuePointItem[]> {
  try {
    let movieId: string | undefined;
    let movieKind: string = "movie";
    let effectiveDurationSec =
      durationSecondsOverride && Number.isFinite(durationSecondsOverride) && durationSecondsOverride > 60
        ? Math.floor(durationSecondsOverride)
        : 0;

    const [movieRow] = await db
      .select({
        id: movies.id,
        kind: movies.kind,
        durationMinutes: movies.durationMinutes,
      })
      .from(movies)
      .where(eq(movies.slug, slug))
      .limit(1);

    if (movieRow) {
      movieId = movieRow.id;
      movieKind = movieRow.kind;
      if (!effectiveDurationSec && movieRow.durationMinutes && movieRow.durationMinutes > 5) {
        effectiveDurationSec = movieRow.durationMinutes * 60;
      }
    }

    if (episodeId) {
      const [epRow] = await db
        .select({ durationMinutes: seriesEpisodes.durationMinutes })
        .from(seriesEpisodes)
        .where(eq(seriesEpisodes.id, episodeId))
        .limit(1);
      if (!durationSecondsOverride && epRow?.durationMinutes && epRow.durationMinutes > 3) {
        effectiveDurationSec = epRow.durationMinutes * 60;
      }
    }

    const isSeries = Boolean(episodeId) || movieKind === "series";
    if (!effectiveDurationSec) {
      effectiveDurationSec = isSeries ? 2400 : 5400; // 40m episode or 90m movie fallback
    }

    if (movieId) {
      const dbCuePoints = await db
        .select()
        .from(adCuePoints)
        .where(
          episodeId
            ? eq(adCuePoints.episodeId, episodeId)
            : eq(adCuePoints.movieId, movieId)
        )
        .orderBy(adCuePoints.timestampSeconds);

      const validDbCues = dbCuePoints.filter(
        (cp) => cp.timestampSeconds >= 60 && cp.timestampSeconds <= Math.max(120, effectiveDurationSec - 60)
      );

      if (validDbCues.length > 0) {
        return validDbCues.map((cp) => ({
          timestampSeconds: cp.timestampSeconds,
          formattedTime: formatTime(cp.timestampSeconds),
          cueType: cp.cueType,
          label: cp.label,
          podMaxAds: cp.podMaxAds,
          podMaxDurationSeconds: cp.podMaxDurationSeconds,
        }));
      }
    }

    // Dynamic Tubi-style AVOD cue schedule across the full title runtime
    const minTailBufferSec = isSeries ? 90 : 150;
    const maxCueSec = Math.max(0, effectiveDurationSec - minTailBufferSec);
    let intervalSec: number;
    if (isSeries) {
      intervalSec = effectiveDurationSec <= 1800 ? 360 : 480; // 6m (half-hour sitcom) or 8m (hour drama)
    } else {
      intervalSec = effectiveDurationSec <= 4200 ? 720 : 900; // 12m (short feature) or 15m (feature film)
    }

    const dynamicCueSeconds: number[] = [];
    for (let t = intervalSec; t <= maxCueSec && dynamicCueSeconds.length < 7; t += intervalSec) {
      dynamicCueSeconds.push(t);
    }

    // Ensure at least one mid-roll around midpoint for medium titles (10-15m)
    if (dynamicCueSeconds.length === 0 && effectiveDurationSec >= 600) {
      dynamicCueSeconds.push(Math.floor(effectiveDurationSec / 2));
    }

    return dynamicCueSeconds.map((sec, idx) => ({
      timestampSeconds: sec,
      formattedTime: formatTime(sec),
      cueType: isSeries ? "act_break_avod" : "default_avod",
      label: `Commercial Break ${idx + 1}`,
      podMaxAds: 4,
      podMaxDurationSeconds: 120,
    }));
  } catch (error) {
    logger.warn({ err: error }, "Failed to query cue points, returning defaults");
    return [
      { timestampSeconds: 900, formattedTime: "15:00", cueType: "default_avod", label: "Commercial Break 1", podMaxAds: 4, podMaxDurationSeconds: 120 },
      { timestampSeconds: 1800, formattedTime: "30:00", cueType: "default_avod", label: "Commercial Break 2", podMaxAds: 4, podMaxDurationSeconds: 120 },
      { timestampSeconds: 2700, formattedTime: "45:00", cueType: "default_avod", label: "Commercial Break 3", podMaxAds: 4, podMaxDurationSeconds: 120 },
      { timestampSeconds: 3600, formattedTime: "1:00:00", cueType: "default_avod", label: "Commercial Break 4", podMaxAds: 4, podMaxDurationSeconds: 120 },
      { timestampSeconds: 4500, formattedTime: "1:15:00", cueType: "default_avod", label: "Commercial Break 5", podMaxAds: 4, podMaxDurationSeconds: 120 },
    ];
  }
}

// -------------------------------------------------------------
// 3. AD EVENT TRACKING & REVENUE REPORTING
// -------------------------------------------------------------
export async function trackAdEvent(event: {
  campaignId?: string;
  creativeId?: string;
  movieId?: string;
  episodeId?: string;
  sessionId: string;
  eventType: string;
  placement?: string;
  durationWatched?: number;
  adDuration?: number;
  deviceType?: string;
  clientIp?: string;
  userAgent?: string;
}) {
  try {
    const { campaignId, creativeId, eventType, sessionId } = event;

    // Calculate estimated revenue on complete impression (e.g. $8.50 CPM = $0.0085 per view)
    let estRev = 0;
    if (eventType === "complete") {
      estRev = 0.0085;
      if (campaignId) {
        // Increment metrics
        await db
          .update(adCampaigns)
          .set({
            totalImpressionsServed: sql`${adCampaigns.totalImpressionsServed} + 1`,
            totalCompletions: sql`${adCampaigns.totalCompletions} + 1`,
            spent: sql`${adCampaigns.spent} + ${estRev}`,
            updatedAt: new Date(),
          })
          .where(eq(adCampaigns.id, campaignId))
          .catch(() => {});
      }
    } else if (eventType === "click") {
      if (campaignId) {
        await db
          .update(adCampaigns)
          .set({
            totalClicks: sql`${adCampaigns.totalClicks} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(adCampaigns.id, campaignId))
          .catch(() => {});
      }
    }

    const realCampaignId =
      campaignId && campaignId.length === 36 && !campaignId.startsWith("00000000-0000-0000-0000-")
        ? campaignId
        : null;
    const realCreativeId =
      creativeId && creativeId.length === 36 && !creativeId.startsWith("00000000-0000-0000-0000-")
        ? creativeId
        : null;

    await db.insert(adEvents).values({
      campaignId: realCampaignId,
      creativeId: realCreativeId,
      movieId: event.movieId || null,
      episodeId: event.episodeId || null,
      sessionId: sessionId || "anon",
      eventType,
      placement: event.placement || "preroll",
      durationWatched: event.durationWatched || 0,
      adDuration: event.adDuration || 15,
      estimatedRevenue: estRev.toFixed(4),
      confirmedRevenue: "0.0000",
      deviceType: event.deviceType || "desktop",
      clientIpHash: hashClientIp(event.clientIp),
      userAgent: event.userAgent?.slice(0, 255) || null,
      createdAt: new Date(),
    });

    return { success: true };
  } catch (err) {
    logger.warn({ err }, "Failed to record ad event");
    return { success: false };
  }
}

// -------------------------------------------------------------
// 4. VAST 3.0 / 4.0 XML GENERATOR
// -------------------------------------------------------------
export function generateVastXml(adOrPod: AdItem | AdItem[], baseUrl = "https://familyflix.demuregram.org"): string {
  const ads = Array.isArray(adOrPod) ? adOrPod : [adOrPod];
  const adNodes = ads
    .map((ad, idx) => {
      const clickThrough = ad.clickThroughUrl ? `<ClickThrough><![CDATA[${ad.clickThroughUrl}]]></ClickThrough>` : "";
      const mediaXml = ad.mediaUrl
        ? `<MediaFile id="media-${idx + 1}" delivery="progressive" type="video/mp4" bitrate="1500" width="1920" height="1080" scalable="true" maintainAspectRatio="true">
         <![CDATA[${ad.mediaUrl}]]>
       </MediaFile>`
        : "";
      const dur = Math.max(6, Math.min(120, Math.round(ad.durationSeconds || 15)));
      const hh = Math.floor(dur / 3600).toString().padStart(2, "0");
      const mm = Math.floor((dur % 3600) / 60).toString().padStart(2, "0");
      const ss = (dur % 60).toString().padStart(2, "0");

      return `  <Ad id="${ad.id}" sequence="${idx + 1}">
    <InLine>
      <AdSystem version="1.0">FamilyFlix AVOD Ad Server</AdSystem>
      <AdTitle><![CDATA[${ad.title}]]></AdTitle>
      <Description><![CDATA[${ad.sponsorBadgeText}]]></Description>
      <Error><![CDATA[${baseUrl}${ad.trackingUrls.start}&error=1]]></Error>
      <Impression id="imp-${idx + 1}"><![CDATA[${baseUrl}${ad.trackingUrls.start}]]></Impression>
      <Creatives>
        <Creative id="creative-${ad.creativeId}" sequence="${idx + 1}">
          <Linear>
            <Duration>${hh}:${mm}:${ss}</Duration>
            <TrackingEvents>
              <Tracking event="start"><![CDATA[${baseUrl}${ad.trackingUrls.start}]]></Tracking>
              <Tracking event="firstQuartile"><![CDATA[${baseUrl}${ad.trackingUrls.firstQuartile}]]></Tracking>
              <Tracking event="midpoint"><![CDATA[${baseUrl}${ad.trackingUrls.midpoint}]]></Tracking>
              <Tracking event="thirdQuartile"><![CDATA[${baseUrl}${ad.trackingUrls.thirdQuartile}]]></Tracking>
              <Tracking event="complete"><![CDATA[${baseUrl}${ad.trackingUrls.complete}]]></Tracking>
              <Tracking event="skip"><![CDATA[${baseUrl}${ad.trackingUrls.skip}]]></Tracking>
            </TrackingEvents>
            <VideoClicks>
              ${clickThrough}
              <ClickTracking><![CDATA[${baseUrl}${ad.trackingUrls.click}]]></ClickTracking>
            </VideoClicks>
            <MediaFiles>
              ${mediaXml}
            </MediaFiles>
          </Linear>
        </Creative>
      </Creatives>
    </InLine>
  </Ad>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<VAST version="3.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
${adNodes}
</VAST>`;
}

// -------------------------------------------------------------
// 5. VMAP 1.0 (VIDEO MULTIPLE AD PLAYLIST) GENERATOR
// -------------------------------------------------------------
export function generateVmapXml(cuePoints: CuePointItem[], slug: string, baseUrl = "https://familyflix.demuregram.com"): string {
  const breaks = cuePoints.map((cp, idx) => {
    const hours = Math.floor(cp.timestampSeconds / 3600).toString().padStart(2, "0");
    const mins = Math.floor((cp.timestampSeconds % 3600) / 60).toString().padStart(2, "0");
    const secs = (cp.timestampSeconds % 60).toString().padStart(2, "0");
    const offset = `${hours}:${mins}:${secs}`;

    return `  <vmap:AdBreak timeOffset="${offset}" breakType="linear" breakId="midroll-${idx + 1}">
    <vmap:AdSource id="ad-source-${idx + 1}" allowMultipleAds="true" followRedirects="true">
      <vmap:AdTagURI templateType="vast3"><![CDATA[${baseUrl}/api/v1/ads/vast?placement=midroll&slug=${slug}&time=${cp.timestampSeconds}]]></vmap:AdTagURI>
    </vmap:AdSource>
  </vmap:AdBreak>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<vmap:VMAP xmlns:vmap="http://www.iab.net/videosuite/vmap" version="1.0">
  <vmap:AdBreak timeOffset="start" breakType="linear" breakId="preroll">
    <vmap:AdSource id="ad-source-preroll" allowMultipleAds="true" followRedirects="true">
      <vmap:AdTagURI templateType="vast3"><![CDATA[${baseUrl}/api/v1/ads/vast?placement=preroll&slug=${slug}]]></vmap:AdTagURI>
    </vmap:AdSource>
  </vmap:AdBreak>
${breaks}
</vmap:VMAP>`;
}
