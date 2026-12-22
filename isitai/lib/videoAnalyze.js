// Checks a clip: 12 frames spread over its length are measured one by one, compared with each other, and
// three of them go to the AI image models when there are any.
import sharp from 'sharp'
import { analyzeFramePixels } from './frameStats.js'
import { analyzeAnimatedGif } from './gifDetect.js'
import { temporalConsistency } from './temporal.js'
import { hashImage } from './cache.js'
import { videoFrames } from './ffmpeg.js'
import { askAboutFrames } from './analyze.js'

export class UnreadableVideoError extends Error {
  constructor(reason) { super(`This clip could not be read: ${reason}`); this.status = 415 }
}

export const MAX_VIDEO_BYTES = 25 * 1024 * 1024 // 25 MB clip cap
const KEYFRAMES = 12 // target count (8–16 window)

async function analyzeFrame(jpgBuf) {
  const img = await sharp(jpgBuf).removeAlpha().resize({ width: 256, fit: 'inside' }).raw().toBuffer({ resolveWithObject: true })
  const { data, info } = img
  const st = analyzeFramePixels(data, info.width, info.height, info.channels)
  // Cheap high-pass residual: mean |center - 4-neighbour avg| over interior.
  const w = info.width, h = info.height, ch = info.channels
  let sum = 0, n = 0, lum = []
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = (y * w + x) * ch
    const c = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
    lum.push(c)
    const up = 0.299 * data[i - w * ch] + 0.587 * data[i - w * ch + 1] + 0.114 * data[i - w * ch + 2]
    const dn = 0.299 * data[i + w * ch] + 0.587 * data[i + w * ch + 1] + 0.114 * data[i + w * ch + 2]
    const lf = 0.299 * data[i - ch] + 0.587 * data[i - ch + 1] + 0.114 * data[i - ch + 2]
    const rt = 0.299 * data[i + ch] + 0.587 * data[i + ch + 1] + 0.114 * data[i + ch + 2]
    sum += Math.abs(c - (up + dn + lf + rt) / 4); n++
  }
  const residual = n ? sum / n : 0
  // Grain is what is left after taking away the average of the four neighbours.
  // Compression smooths real footage too, so a smooth frame only leans a little.
  const aiLean = residual < 0.3 ? 58 : residual < 0.7 ? 50 : 38
  return { residual: +residual.toFixed(3), noise: st.noise, detail: +st.textureVar.toFixed(5), brightness: +st.meanLum.toFixed(3), aiLean }
}

function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0 }

export async function analyzeVideoBuffer(buffer, mimeType = 'video/mp4') {
  const sha = hashImage(buffer)
  let clip
  const isGif = /gif/i.test(mimeType) || buffer.subarray(0, 3).toString('latin1') === 'GIF'
  try { clip = await videoFrames(buffer, KEYFRAMES) } catch (error) { throw new UnreadableVideoError(error.message) }

  const signals = []
  let own, perFrame, temporal
  if (isGif) {
    const gif = await analyzeAnimatedGif(buffer)
    signals.push(...gif.signals, ...(gif.consistency?.signals || []))
    perFrame = gif.perFrame || []
    temporal = gif.temporal
    own = clamp(gif.score + (gif.consistency?.score || 0), 1, 99)
  } else {
    const frames = await Promise.all(clip.frames.map(analyzeFrame))
    const grain = median(frames.map(f => f.residual))
    const steady = temporalConsistency(frames)
    signals.push({ label: `${frames.length} frames checked${clip.seconds ? `, spread over ${clip.seconds.toFixed(1)} seconds` : ''}`, suspicious: false })
    signals.push(grain < 0.3
      ? { label: `Hardly any grain (${grain.toFixed(2)})`, why: 'Camera footage has grain. Generated clips often have none, but strong compression removes it as well.', suspicious: true }
      : { label: `Grain in the frames (${grain.toFixed(2)})`, why: 'Grain that is there throughout suits real footage.', suspicious: false })
    if (frames.filter(f => f.detail < 0.0002).length > frames.length / 2) signals.push({ label: 'Most frames are flat areas with little texture', suspicious: false })
    signals.push(...steady.signals)
    perFrame = frames.map((frame, t) => ({ t, ...frame }))
    temporal = { medianResidual: +grain.toFixed(3), ...steady.stats }
    own = clamp(Math.round(median(frames.map(f => f.aiLean)) + steady.score), 1, 99)
  }

  const picks = [...new Set([0.15, 0.5, 0.85].map(part => Math.floor(part * (clip.frames.length - 1))))]
  const models = await askAboutFrames(picks.map(i => clip.frames[i]))
  const asked = models.combined != null
  const score = asked ? Math.round(models.combined * 0.75 + own * 0.25) : own
  if (asked) signals.unshift({ label: `The AI models give ${models.combined}% on ${picks.length} frames`, suspicious: models.combined >= 60 })

  const half = asked ? (models.disagreement ? 22 : 14) : 26
  const band = { lo: Math.max(0, score - half), hi: Math.min(100, score + half) }
  band.label = `${band.lo}–${band.hi}%`
  return {
    id: sha.slice(0, 16), sha256: sha, kind: 'video', mode: isGif ? 'gif' : 'video',
    score, band, verdict: verdictFor(score, asked), confidence: asked && !models.disagreement ? 'medium' : 'low',
    degraded: models.degraded, degradedReason: models.degradedReason,
    layers: { models: { available: asked, combined: models.combined, results: models.models, failed: models.failed, signals: [] }, frames: { score: own, signals } },
    seconds: clip.seconds, framesSampled: perFrame.length, perFrame: perFrame.slice(0, 16), temporal,
    signals, analyzedAt: Date.now(),
    privacy: 'The clip was checked in memory and a temporary file, and deleted. Nothing is stored.',
  }
}

function verdictFor(score, asked) {
  if (score >= 60) return { level: 'likely-ai', emoji: '⚠️', color: '#f97316', line1: asked ? 'This clip appears to be AI-generated' : 'The frames lean towards AI-generated' }
  if (score < 38 && asked) return { level: 'likely-real', emoji: '✅', color: '#22c55e', line1: 'This clip appears to be real footage' }
  return { level: 'uncertain', emoji: '🤔', color: '#eab308', line1: asked ? 'Mixed evidence in this clip' : 'The frames alone do not settle it' }
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }
