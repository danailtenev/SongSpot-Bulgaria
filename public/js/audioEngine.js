// Sample-accurate Web Audio API engine for 0.1s -> 0.5s -> 2s -> 8s -> 15s clip playback
function seedToUnitFloat(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return ((seed % 1) + 1) % 1;
  }
  if (typeof seed === 'string' && seed.length > 0) {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) / 0x100000000;
  }
  return Math.random();
}

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.gainNode = null;
    this.currentBuffer = null;
    this.currentSongId = null;
    this.onsetOffset = 0;
    this.activeSource = null;
    this.activeEnv = null;
    this.isPlaying = false;
    this.playStartedAt = 0;
    this.playStartOffset = 0;
    this.playMaxDuration = 0;
    this.playDuration = 0;
    this.rafId = null;
    this.volume = 0.45;
    this.onStateChange = null; // (isPlaying, currentSec, maxSec) => void

    // Background audio prefetch cache (max 3 decoded buffers for instant Next round)
    this.prefetchedBuffers = new Map(); // songId -> { buffer, onsetOffset, difficulty }
    this.prefetchPromises = new Map();  // songId -> Promise<boolean>

    // Fallback HTML5 audio if Web Audio decode fails on an exotic codec
    this.fallbackAudio = null;
    this.fallbackTimer = null;
    this.iosUnlocked = false;
    this.playRequestId = 0;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  /**
   * Unlocks Web Audio on iOS Safari / mobile browsers on the first user touch/click gesture
   * so the very first 0.1s snippet plays cleanly with zero dropped onset transient.
   */
  unlockOnGesture() {
    if (this.iosUnlocked) return;
    this.ensureContext();
    if (!this.ctx) return;
    try {
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      const silent = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.ctx.destination);
      src.start(0);
      this.iosUnlocked = true;
    } catch {}
  }

  setVolume(val0to100) {
    const normalized = Math.max(0, Math.min(1, Number(val0to100) / 100));
    // Perceptual curve so 25% feels natural like Songspot's default 25
    this.volume = Math.pow(normalized, 1.35);
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(this.volume, this.ctx.currentTime);
    }
    if (this.fallbackAudio) {
      this.fallbackAudio.volume = this.volume;
    }
  }

  /**
   * Subtle synthesized countdown tick for Party Mode final 3 seconds.
   * Routes through this.gainNode so it automatically respects the volume slider.
   */
  playSfx(kind) {
    if (kind !== 'tick' || this.volume <= 0.001) return;
    try {
      this.ensureContext();
      if (!this.ctx || !this.gainNode || this.ctx.state !== 'running') return;
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const env = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      env.gain.setValueAtTime(0.0001, now);
      env.gain.linearRampToValueAtTime(0.1, now + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
      osc.connect(env);
      env.connect(this.gainNode);
      osc.start(now);
      osc.stop(now + 0.06);
    } catch {}
  }

  /**
   * Picks a random (or deterministically seeded) audible drop point anywhere in the playable
   * window of the 30s preview while guaranteeing >= 15s remain for the final stage, then snaps
   * to a crisp musical transient/non-silent window so 0.1s clips always hit real audio.
   */
  detectOnset(audioBuffer, difficulty = 1, clipSeed = null) {
    const channel = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;
    const totalDuration = audioBuffer.duration;

    // Windowed RMS energy helper (20ms windows) so tiny pops don't fool onset detection
    const winSize = Math.max(256, Math.floor(sampleRate * 0.02));
    const step = Math.max(128, Math.floor(winSize / 2));
    const computeRms = (startIdx) => {
      const end = Math.min(channel.length, startIdx + winSize);
      if (end <= startIdx) return 0;
      let sumSq = 0;
      for (let j = startIdx; j < end; j++) {
        const s = channel[j];
        sumSq += s * s;
      }
      return Math.sqrt(sumSq / (end - startIdx));
    };

    // Always preserve >= 15.25s for the final 15s clip stage
    const maxSafeStartSec = Math.max(0, totalDuration - 15.25);
    const maxSafeSample = Math.min(channel.length - winSize, Math.floor(maxSafeStartSec * sampleRate));

    // 1. Find the first non-silent point in the preview (skips encoder lead-in silence)
    let firstAudibleSec = 0;
    const leadThreshold = 0.022;
    for (let i = 0; i < maxSafeSample; i += step) {
      if (computeRms(i) >= leadThreshold) {
        firstAudibleSec = Math.max(0, (i / sampleRate) - 0.008);
        break;
      }
    }

    const usableSpan = maxSafeStartSec - firstAudibleSec;
    if (usableSpan < 1.2) {
      return firstAudibleSec;
    }

    // 2. Choose random / seeded target drop position across the entire usable window
    const r = seedToUnitFloat(clipSeed);
    const targetSec = firstAudibleSec + r * usableSpan;
    const scanStartSample = Math.max(0, Math.floor(targetSec * sampleRate));
    const scanEndSec = Math.min(maxSafeStartSec, targetSec + 1.8);
    const scanEndSample = Math.min(channel.length - winSize, Math.floor(scanEndSec * sampleRate));

    // 3. Snap to the first energetic audible window at/after targetSec (never starts in dead air)
    const dropThreshold = 0.028;
    let bestFallbackSample = scanStartSample;
    let bestFallbackRms = -1;

    for (let i = scanStartSample; i <= scanEndSample; i += step) {
      const rms = computeRms(i);
      if (rms >= dropThreshold) {
        return Math.max(firstAudibleSec, (i / sampleRate) - 0.008);
      }
      if (rms > bestFallbackRms) {
        bestFallbackRms = rms;
        bestFallbackSample = i;
      }
    }

    // If the forward neighborhood was a quiet break, check a brief lookback before falling back to loudest point
    if (bestFallbackRms < 0.015) {
      const backStart = Math.max(Math.floor(firstAudibleSec * sampleRate), scanStartSample - Math.floor(1.2 * sampleRate));
      for (let i = scanStartSample; i >= backStart; i -= step) {
        const rms = computeRms(i);
        if (rms >= dropThreshold) {
          return Math.max(firstAudibleSec, (i / sampleRate) - 0.008);
        }
        if (rms > bestFallbackRms) {
          bestFallbackRms = rms;
          bestFallbackSample = i;
        }
      }
    }

    return Math.max(firstAudibleSec, (bestFallbackSample / sampleRate) - 0.008);
  }

  /**
   * Quietly fetches and decodes a future round's audio buffer in the background
   * without interrupting the currently playing preview.
   */
  prefetchAudio({ songId, audioUrl, directPreviewUrl, difficulty = 1, clipSeed = null }) {
    if (!songId) return Promise.resolve(false);
    const cached = this.prefetchedBuffers.get(songId);
    if (cached) {
      if (cached.difficulty !== difficulty || cached.clipSeed !== clipSeed) {
        cached.onsetOffset = this.detectOnset(cached.buffer, difficulty, clipSeed);
        cached.difficulty = difficulty;
        cached.clipSeed = clipSeed;
      }
      return Promise.resolve(true);
    }
    if (this.prefetchPromises.has(songId)) {
      return this.prefetchPromises.get(songId);
    }

    const promise = (async () => {
      try {
        this.ensureContext();
        if (!this.ctx) return false;
        const urlsToTry = [audioUrl, directPreviewUrl].filter(Boolean);
        for (const url of urlsToTry) {
          try {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const arrayBuf = await res.arrayBuffer();
            const decoded = await this.ctx.decodeAudioData(arrayBuf.slice(0));
            const onsetOffset = this.detectOnset(decoded, difficulty, clipSeed);
            if (this.prefetchedBuffers.size >= 3) {
              const oldest = this.prefetchedBuffers.keys().next().value;
              this.prefetchedBuffers.delete(oldest);
            }
            this.prefetchedBuffers.set(songId, { buffer: decoded, onsetOffset, difficulty, clipSeed });
            return true;
          } catch {}
        }
        return false;
      } finally {
        this.prefetchPromises.delete(songId);
      }
    })();

    this.prefetchPromises.set(songId, promise);
    return promise;
  }

  async loadRoundAudio({ songId, audioUrl, directPreviewUrl, difficulty = 1, clipSeed = null }) {
    this.stop();
    this.currentBuffer = null;
    this.currentSongId = songId;
    this.onsetOffset = 0;
    this.fallbackUrl = directPreviewUrl || audioUrl;

    this.ensureContext();

    // Consume an already-prefetched (or in-flight prefetched) buffer for instant playback
    if (this.prefetchPromises.has(songId)) {
      await this.prefetchPromises.get(songId);
      if (this.currentSongId !== songId) return false;
    }
    const prefetched = this.prefetchedBuffers.get(songId);
    if (prefetched) {
      this.prefetchedBuffers.delete(songId);
      this.currentBuffer = prefetched.buffer;
      this.onsetOffset = (prefetched.difficulty === difficulty && prefetched.clipSeed === clipSeed)
        ? prefetched.onsetOffset
        : this.detectOnset(prefetched.buffer, difficulty, clipSeed);
      return true;
    }

    const urlsToTry = [audioUrl, directPreviewUrl].filter(Boolean);
    let lastErr = null;

    for (const url of urlsToTry) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const arrayBuf = await res.arrayBuffer();
        // Guard against stale load if round changed mid-fetch
        if (this.currentSongId !== songId) return false;

        const decoded = await this.ctx.decodeAudioData(arrayBuf.slice(0));
        if (this.currentSongId !== songId) return false;

        this.currentBuffer = decoded;
        this.onsetOffset = this.detectOnset(decoded, difficulty, clipSeed);
        return true;
      } catch (err) {
        lastErr = err;
      }
    }

    console.warn('[AudioEngine] Falling back to HTMLAudioElement:', lastErr?.message);
    if (this.fallbackUrl) {
      this.onsetOffset = 0.25 + seedToUnitFloat(clipSeed) * 12;
      this.fallbackAudio = new Audio(this.fallbackUrl);
      this.fallbackAudio.preload = 'auto';
      this.fallbackAudio.volume = this.volume;
      return true;
    }
    return false;
  }

  playSnippet(durationSeconds) {
    this.ensureContext();

    // Toggle stop if currently playing
    if (this.isPlaying) {
      this.stop();
      return;
    }

    this.playFrom(0, durationSeconds);
  }

  /**
   * Seek to a specific offset (in seconds relative to onsetOffset) and play
   * through the end of maxDurationSeconds without flickering play state.
   */
  playFrom(startSeconds, maxDurationSeconds) {
    this.ensureContext();
    this.stopInternal(false);
    const reqId = ++this.playRequestId;

    if (this.currentBuffer) {
      const startBufferPlayback = () => {
        if (this.playRequestId !== reqId || !this.currentBuffer || !this.ctx) return;
        const maxAvail = Math.max(0.08, this.currentBuffer.duration - this.onsetOffset);
        const actualMax = Math.min(maxDurationSeconds, maxAvail);
        const safeStart = Math.max(0, Math.min(startSeconds, Math.max(0, actualMax - 0.04)));
        const remaining = Math.max(0.04, actualMax - safeStart);

        const source = this.ctx.createBufferSource();
        source.buffer = this.currentBuffer;

        // Per-play envelope node: smooth micro fade-in & exponential fade-out eliminate cutoff clicks
        const env = this.ctx.createGain();
        const now = this.ctx.currentTime;
        const fadeIn = remaining <= 0.2 ? Math.min(0.004, remaining * 0.08) : Math.min(0.006, remaining * 0.06);
        const fadeOut = remaining <= 0.2 ? Math.min(0.024, remaining * 0.24) : Math.min(0.036, remaining * 0.14);
        const fadeOutStart = Math.max(now + fadeIn, now + remaining - fadeOut);

        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(1.0, now + fadeIn);
        env.gain.setValueAtTime(1.0, fadeOutStart);
        env.gain.exponentialRampToValueAtTime(0.0001, now + remaining);

        source.connect(env);
        env.connect(this.gainNode);

        this.activeSource = source;
        this.activeEnv = env;
        this.isPlaying = true;
        this.playStartedAt = now;
        this.playStartOffset = safeStart;
        this.playMaxDuration = actualMax;
        this.playDuration = remaining;

        source.onended = () => {
          if (this.activeSource === source) {
            this.activeSource = null;
            this.activeEnv = null;
            this.isPlaying = false;
            if (this.rafId) {
              cancelAnimationFrame(this.rafId);
              this.rafId = null;
            }
            this.onStateChange?.(false, actualMax, actualMax);
          }
        };

        source.start(now, this.onsetOffset + safeStart, remaining);
        this.onStateChange?.(true, safeStart, actualMax);
        this.tickProgress();
      };

      // On iOS Safari, wait for AudioContext.resume() if still suspended so the 0.1s onset isn't dropped
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().then(startBufferPlayback).catch(startBufferPlayback);
      } else {
        startBufferPlayback();
      }
      return;
    }

    // HTML5 Audio fallback
    if (this.fallbackAudio) {
      const actualMax = Math.max(0.08, maxDurationSeconds);
      const safeStart = Math.max(0, Math.min(startSeconds, Math.max(0, actualMax - 0.04)));
      const remaining = Math.max(0.04, actualMax - safeStart);
      this.fallbackAudio.currentTime = (this.onsetOffset || 0.25) + safeStart;
      this.isPlaying = true;
      this.playStartedAt = performance.now() / 1000;
      this.playStartOffset = safeStart;
      this.playMaxDuration = actualMax;
      this.playDuration = remaining;
      this.onStateChange?.(true, safeStart, actualMax);
      this.fallbackAudio.play().then(() => {
        this.tickFallbackProgress();
        this.fallbackTimer = setTimeout(() => {
          this.stop();
        }, remaining * 1000);
      }).catch(() => {
        this.stop();
      });
    }
  }

  playFullPreview() {
    if (!this.currentBuffer && !this.fallbackAudio) return;
    const fullDur = this.currentBuffer ? Math.max(1, this.currentBuffer.duration - this.onsetOffset) : 28;
    this.playFrom(0, fullDur);
  }

  tickProgress() {
    if (!this.isPlaying || !this.ctx) return;
    const elapsed = Math.max(0, this.ctx.currentTime - this.playStartedAt);
    const currentSec = Math.min(this.playMaxDuration, this.playStartOffset + elapsed);
    this.onStateChange?.(true, currentSec, this.playMaxDuration);
    if (currentSec < this.playMaxDuration && this.isPlaying) {
      this.rafId = requestAnimationFrame(() => this.tickProgress());
    }
  }

  tickFallbackProgress() {
    if (!this.isPlaying || !this.fallbackAudio) return;
    const elapsed = Math.max(0, performance.now() / 1000 - this.playStartedAt);
    const currentSec = Math.min(this.playMaxDuration, this.playStartOffset + elapsed);
    this.onStateChange?.(true, currentSec, this.playMaxDuration);
    if (currentSec < this.playMaxDuration && this.isPlaying) {
      this.rafId = requestAnimationFrame(() => this.tickFallbackProgress());
    }
  }

  stopInternal(notify = true) {
    this.playRequestId += 1;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.activeSource) {
      const oldSource = this.activeSource;
      const oldEnv = this.activeEnv;
      this.activeSource = null;
      this.activeEnv = null;
      try {
        oldSource.onended = null;
        if (oldEnv && this.ctx && this.ctx.state === 'running') {
          const now = this.ctx.currentTime;
          const curVal = Math.max(0.0001, oldEnv.gain.value || 1.0);
          oldEnv.gain.cancelScheduledValues(now);
          oldEnv.gain.setValueAtTime(curVal, now);
          oldEnv.gain.exponentialRampToValueAtTime(0.0001, now + 0.018);
          oldSource.stop(now + 0.022);
        } else {
          oldSource.stop();
        }
      } catch {}
    }
    if (this.fallbackAudio) {
      try {
        this.fallbackAudio.pause();
      } catch {}
    }
    if (this.isPlaying) {
      this.isPlaying = false;
      if (notify) {
        this.onStateChange?.(false, 0, this.playMaxDuration);
      }
    }
  }

  stop() {
    this.stopInternal(true);
  }
}
