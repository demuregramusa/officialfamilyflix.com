/**
 * Shared global audio & speech playback lock for RAVEN / PRINCETON Concierge,
 * AI Assistant Modal, and Account Settings voice previews.
 * Ensures only a single voice/audio source can play at any time and prevents
 * overlapping or queued async TTS responses from stacking.
 */

let playbackGeneration = 0;
let activeAudio: HTMLAudioElement | null = null;
let activeObjectUrl: string | null = null;
let activeAbortController: AbortController | null = null;
let activeOnStop: (() => void) | null = null;

function cleanupActiveMedia(): void {
  if (activeAbortController) {
    try {
      activeAbortController.abort();
    } catch {}
    activeAbortController = null;
  }

  if (activeAudio) {
    try {
      activeAudio.onplay = null;
      activeAudio.onended = null;
      activeAudio.onerror = null;
      activeAudio.pause();
      activeAudio.currentTime = 0;
      activeAudio.removeAttribute("src");
    } catch {}
    activeAudio = null;
  }

  if (activeObjectUrl) {
    try {
      URL.revokeObjectURL(activeObjectUrl);
    } catch {}
    activeObjectUrl = null;
  }

  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {}
  }
}

export function getCurrentPlaybackGeneration(): number {
  return playbackGeneration;
}

/**
 * Stops any ongoing SpeechSynthesis, pauses & clears any active HTMLAudioElement,
 * aborts any in-flight TTS HTTP request, bumps the generation counter, and invokes
 * the previous playback owner's onStop callback.
 */
export function stopAllAssistantAudio(): void {
  playbackGeneration += 1;
  const previousOnStop = activeOnStop;
  activeOnStop = null;
  cleanupActiveMedia();
  if (previousOnStop) {
    try {
      previousOnStop();
    } catch {}
  }
}

/**
 * Claims exclusive global playback ownership. Stops any currently active or
 * pending playback across all components first, returning a generation token
 * and AbortSignal for async TTS requests.
 */
export function claimPlaybackSlot(onStop?: () => void): {
  generation: number;
  signal: AbortSignal;
} {
  stopAllAssistantAudio();
  const controller = new AbortController();
  activeAbortController = controller;
  activeOnStop = onStop ?? null;
  return {
    generation: playbackGeneration,
    signal: controller.signal,
  };
}

/**
 * Attaches an HTMLAudioElement to the active playback slot if the generation
 * matches. Returns false if the slot was already superseded or stopped.
 */
export function attachPlaybackAudio(
  generation: number,
  audio: HTMLAudioElement,
  objectUrl?: string
): boolean {
  if (generation !== playbackGeneration) {
    try {
      audio.pause();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    } catch {}
    return false;
  }
  activeAudio = audio;
  activeObjectUrl = objectUrl ?? null;
  return true;
}

/**
 * Releases the active audio/callback references when playback finishes naturally
 * for the given generation without disturbing newer playback slots.
 */
export function releasePlaybackSlot(generation: number): void {
  if (generation !== playbackGeneration) return;
  if (activeAudio) {
    activeAudio.onplay = null;
    activeAudio.onended = null;
    activeAudio.onerror = null;
    activeAudio = null;
  }
  if (activeObjectUrl) {
    try {
      URL.revokeObjectURL(activeObjectUrl);
    } catch {}
    activeObjectUrl = null;
  }
  activeAbortController = null;
  activeOnStop = null;
}
