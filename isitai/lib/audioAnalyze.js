// ─── isitaudio pipeline orchestrator ─────────────────────────────────────────
// Mirrors lib/analyze.js (images) and lib/textAnalyze.js (text): fuses the PCM
// statistics from audioDetect.js with container-structure checks, an optional
// neural anti-spoofing worker model and the waveform localization strip into
// ONE response envelope the shared UI consumes:
//   { kind, score, band, verdict, confidence, degraded, layers{...}, waveform }

import { analyzeAudioBuffer } from './audioDetect.js'
import { explainSignal } from './signals.js'

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

// ─── Layer: container & header structure ─────────────────────────────────────
const AUDIO_MAKERS = [['ElevenLabs', /eleven ?labs/i], ['Suno', /\bsuno\b/i], ['Udio', /\budio\b/i], ['Murf', /\bmurf\b/i], ['PlayHT', /play\.?ht/i]]

export function analyzeAudioStructure(buffer, mimeType = '') {
  const head = buffer.subarray(0, 64)
  const latin = head.toString('latin1')
  const signals = []
  let s = 0

  if (/^RIFF/.test(latin) && /^WAVE/.test(latin.slice(8, 12))) {
    // canonical WAV: data chunk size should match file length closely
    const dv = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    let dataChunk = null, dataStart = 44, fmtBytes = null
    for (let off = 12; off + 8 <= Math.min(buffer.length, 4096); ) {
      const id = buffer.toString('latin1', off, off + 4)
      const size = dv.getUint32(off + 4, true)
      if (id === 'data') { dataChunk = size; dataStart = off + 8; break }
      if (id === 'fmt ') fmtBytes = size
      off += 8 + size + (size % 2)
    }
    if (dataChunk != null && dataChunk !== 0xffffffff && dataChunk - (buffer.length - dataStart) > Math.max(64, buffer.length * 0.05)) {
      s += 10; signals.push({ label: 'WAV data-chunk length disagrees with file size — cut off or edited afterwards', suspicious: true })
    } else {
      signals.push({ label: 'Well-formed WAV container (RIFF/fmt/data consistent)', suspicious: false })
    }
    if (fmtBytes === 40) signals.push({ label: 'Extended WAV format, as audio programs export it', suspicious: false })
  } else if (/^OggS/.test(latin)) {
    signals.push({ label: 'Ogg file', suspicious: false })
  } else if (/^fLaC/.test(latin)) {
    signals.push({ label: 'FLAC file', suspicious: false })
  } else if (latin.slice(4, 8) === 'ftyp') {
    signals.push({ label: `MPEG-4 audio (${latin.slice(8, 12).trim()})`, suspicious: false })
  } else if (/^ID3/.test(latin) || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) || mimeType.includes('mpeg')) {
    const start = buffer.toString('latin1', 0, 4096)
    const maker = AUDIO_MAKERS.find(([, pattern]) => pattern.test(start))
    if (maker) { s += 60; signals.push({ label: `The file names a voice or music generator: ${maker[0]}`, suspicious: true }) }
    else if (/Lavf|Lavc/.test(start)) signals.push({ label: 'Saved with ffmpeg, as many apps and websites do', suspicious: false })
    else signals.push({ label: 'MP3 file', suspicious: false })
  } else {
    s += 6; signals.push({ label: 'Unrecognized audio container ', suspicious: true })
  }

  return { score: clamp(s + 20, 0, 90), signals, confidence: 'low' }
}

// Optional neural anti-deepfake model through the self-hosted worker.
export async function classifyAudioWithWorker(pcm) {
  const base = process.env.MODEL_WORKER_URL
  if (!base) return null
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), 20_000)
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/audio-classify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(process.env.MODEL_WORKER_TOKEN ? { Authorization: `Bearer ${process.env.MODEL_WORKER_TOKEN}` } : {}),
      },
      body: Buffer.from(Float32Array.from(pcm.subarray(0, 16000 * 30), v => v / 32768).buffer), // the first 30 seconds
      signal: controller.signal,
    })
    clearTimeout(t)
    if (!res.ok) throw new Error(`worker HTTP ${res.status}`)
    const j = await res.json()
    if (typeof j.aiScore !== 'number') throw new Error('worker: missing aiScore')
    return { name: j.model || 'self-hosted-asv', shortName: `worker:${(j.model || 'asvspoof').split('/').pop()}`, aiScore: Math.round(j.aiScore), source: 'worker' }
  } catch (e) {
    clearTimeout(t)
    throw new Error(String(e?.message || e).slice(0, 120))
  }
}

const annotate = arr => (arr || []).map(s => ({ ...s, why: s.why || explainSignal(s.label) }))

/**
 * Full audio-analysis pipeline: PCM forensics + container structure + optional
 * neural model, fused like the image detector's nine-layer ensemble.
 */
export async function analyzeAudioPassage(buffer, mimeType = 'audio/mpeg') {
  const { pcm: samples, ...pcm } = await analyzeAudioBuffer(buffer, mimeType)
  const structure = analyzeAudioStructure(buffer, mimeType)

  let model = null, modelError = null
  try { model = await classifyAudioWithWorker(samples) } catch (e) { modelError = String(e?.message || e).slice(0, 120) }

  // fuse: PCM stats own the score; structure nudges; model dominates when present
  let score = pcm.score
  score = Math.round(score * 0.7 + structure.score * 0.3)
  if (model) score = Math.round(score * 0.25 + model.aiScore * 0.75)
  const named = structure.score >= 60 // the file itself names a voice generator
  if (named) score = Math.max(score, 90)
  else if (!model) score = Math.min(score, 58) // statistics alone cannot carry a verdict
  score = clamp(score, 1, 99)

  const half = named ? 8 : model ? 14 : 22
  const lo = clamp(score - half, 0, 100), hi = clamp(score + half, 0, 100)
  const band = { lo, hi, label: `${lo}–${hi}%`, width: hi - lo }
  const verdict = score >= 60
    ? { level: 'likely-ai', emoji: '⚠️', color: '#f97316', line1: 'This audio appears to be AI-generated' }
    : band.lo < 60 && band.hi >= 38
      ? { level: 'uncertain', emoji: '🤔', color: '#eab308', line1: "We're uncertain about this audio" }
      : { level: 'likely-real', emoji: '✅', color: '#22c55e', line1: 'This audio appears to be a genuine recording' }

  return {
    ...pcm,
    score, band, verdict,
    confidence: model ? 'medium' : pcm.confidence,
    degraded: !model,
    degradedReason: model ? null : 'No AI model took part, only the statistics of the sound.',
    modelError,
    layers: {
      models: {
        available: !!model,
        degraded: !model,
        reason: model ? null : 'no anti-spoofing model attached',
        combined: model?.aiScore ?? null,
        results: model ? [{ name: model.name, shortName: model.shortName, weight: 0.55, aiScore: model.aiScore }] : [],
        failed: modelError ? [modelError] : [],
        disagreement: false, spread: 0,
        confidence: model ? 'medium' : 'very_low',
      },
      waveform: { score: pcm.score, decoded: pcm.decoded, stats: pcm.stats, signals: annotate(pcm.signals) },
      structure: { ...structure, signals: annotate(structure.signals) },
    },
  }
}
