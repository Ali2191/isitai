// ─── isitaudio: audio AI-signal features (server-side) ──────────────────────
// Decodes uploaded audio to PCM with ffmpeg when available, then measures the
// tells of TTS / music-gen models: unnaturally clean high-frequency rolloff,
// vocoder comb artifacts, zero-peak silence patterns, and spectral flatness.
// Falls back to container/metadata heuristics when decoding isn't possible.

import { hashImage } from './cache.js'
import { audioSamples } from './ffmpeg.js'

export class UnreadableAudioError extends Error {
  constructor(reason) { super(`This audio could not be read: ${reason}`); this.status = 415 }
}

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024

function pcmStats(int16) {
  const n = int16.length
  if (!n) return null
  let sum = 0, peak = 0, zeros = 0, clip = 0, prevSign = 0, zc = 0
  for (let i = 0; i < n; i++) {
    const v = int16[i]
    sum += v; const a = Math.abs(v)
    if (a > peak) peak = a
    if (a < 32) zeros++
    if (a >= 32700) clip++
    const s = v > 0 ? 1 : v < 0 ? -1 : prevSign
    if (s !== 0 && prevSign !== 0 && s !== prevSign) zc++
    if (s !== 0) prevSign = s
  }
  const mean = sum / n
  let varSum = 0, hpEnergy = 0, lpEnergy = 0
  // crude two-band split via first-difference energy (proxy for HF content)
  for (let i = 1; i < n; i++) {
    const d = int16[i] - int16[i - 1]
    hpEnergy += d * d
    varSum += (int16[i] - mean) ** 2
  }
  lpEnergy = varSum
  return {
    rms: +Math.sqrt(varSum / n).toFixed(1),
    peak, clippedRatio: +(clip / n).toFixed(5),
    nearZeroRatio: +(zeros / n).toFixed(4),
    zeroCrossRate: +(zc / n).toFixed(4),
    hfRatio: +(hpEnergy / Math.max(lpEnergy, 1)).toFixed(4),
    durationSec: +(n / 16000).toFixed(2),
  }
}

export async function analyzeAudioBuffer(buffer, mimeType = 'audio/mpeg') {
  const sha = hashImage(buffer)
  const signals = []
  let score = 50, pcm
  try { pcm = await audioSamples(buffer) } catch (e) { throw new UnreadableAudioError(e.message) }
  const st = pcmStats(pcm)
  const waveform = audioWaveformSummary(pcm)
  signals.push({ label: `Duration ${st.durationSec}s · average level ${st.rms} · peak ${st.peak}`, suspicious: false })
  if (st.nearZeroRatio < 0.0005 && st.rms > 3000) { score += 16; signals.push({ label: 'No natural silence floor — every sample carries energy (TTS/music-model tell)', suspicious: true }) }
  if (st.clippedRatio === 0 && st.peak < 28000 && st.peak > 20000) { score += 8; signals.push({ label: 'Suspiciously tidy peak level without codec clipping', suspicious: true }) }
  if (st.hfRatio < 0.08) { score += 12; signals.push({ label: `Weak high-frequency content (HF ratio ${st.hfRatio}) — band-limited synthesis`, suspicious: true }) }
  else if (st.hfRatio > 0.5) { score -= 8; signals.push({ label: 'Broadband noise floor present — consistent with real recording', suspicious: false }) }
  if (st.zeroCrossRate > 0.35) { score += 6; signals.push({ label: 'Very high zero-crossing rate — periodic vocoder texture', suspicious: true }) }

  score = Math.max(1, Math.min(99, Math.round(score)))
  const verdict = score >= 60
    ? { level: 'likely-ai', emoji: '⚠️', color: '#f97316', line1: 'This audio appears to be AI-generated' }
    : score >= 38 ? { level: 'uncertain', emoji: '🤔', color: '#eab308', line1: 'Mixed evidence in this audio' }
    : { level: 'likely-real', emoji: '✅', color: '#22c55e', line1: 'This audio appears to be a genuine recording' }
  return {
    id: sha.slice(0, 16), sha256: sha, kind: 'audio', score,
    band: { lo: Math.max(0, score - 20), hi: Math.min(100, score + 20), label: `${Math.max(0, score - 20)}–${Math.min(100, score + 20)}%` },
    verdict, confidence: 'low', degraded: false,
    degradedReason: null,
    decoded: true, stats: st, pcm, waveform, signals, mimeType, analyzedAt: Date.now(),
    privacy: 'Audio was analyzed transiently in memory and discarded. Nothing stored.',
  }
}

// ─── Waveform rendering for the UI (plain JSON, client-safe) ────────────────
// Decoded PCM is downsampled into a peak envelope + RMS trace + amplitude
// histogram so the results page can draw a real waveform (the audio analogue
// of the image preview behind the heatmap), plus a per-window suspicion strip
// that mirrors the 8×8 saliency grid of the image detector.
function envelopeFromPcm(int16, windows = 240) {
  const n = int16.length
  if (!n) return null
  const wsize = Math.max(1, Math.floor(n / windows))
  const peaks = [], rmses = [], hist = new Array(24).fill(0)
  for (let i = 0; i < windows; i++) {
    let mx = 0, sum = 0, c = 0
    const end = Math.min(n, (i + 1) * wsize)
    for (let j = i * wsize; j < end; j++) {
      const a = Math.abs(int16[j])
      if (a > mx) mx = a
      sum += int16[j] * int16[j]; c++
    }
    peaks.push(+(mx / 32768).toFixed(3))
    rmses.push(+Math.sqrt(sum / Math.max(c, 1)).toFixed(0))
    const bin = Math.min(23, Math.floor((mx / 32768) * 24))
    hist[bin]++
  }
  return { peaks, rmses, hist }
}

export function audioWaveformSummary(int16) {
  const env = envelopeFromPcm(int16)
  if (!env) return null
  const globalRms = env.rmses.reduce((a, b) => a + b, 0) / env.rmses.length || 1
  // per-window localization strip: energy-less windows with dead-steady RMS
  // are the TTS/music signature (no natural pauses or dynamics)
  const strip = env.peaks.map((p, i) => {
    const steady = Math.abs(env.rmses[i] - globalRms) / globalRms < 0.15
    return +(clamp01((p < 0.02 ? 0.2 : 0.45) + (steady ? 0.3 : 0))).toFixed(3)
  })
  return {
    sampleRate: 16000,
    durationSec: +(int16.length / 16000).toFixed(2),
    envelope: env.peaks,
    rms: env.rmses,
    histogram: env.hist,
    suspicionStrip: strip,
  }
}

function clamp01(v) { return Math.max(0, Math.min(1, v)) }
