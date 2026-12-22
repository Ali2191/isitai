// A shared report is carried by its own link: the result is packed into the id. There is nothing to store,
// so the link works on every server, and it stops working after seven days.
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { explainSignal } from './signals.js'

export const REPORT_DAYS = 7
const DAY = 86_400_000
const MAX_LENGTH = 7000 // browsers and hosts accept much longer links, chat apps do not

const text = (value, length) => (value == null ? undefined : String(value).slice(0, length))
const number = value => (Number.isFinite(value) ? value : undefined)

/** Keeps only the fields a report shows. The input comes from the visitor, so every field is checked. */
function slim(result, signalsPerLayer) {
  const layers = {}
  for (const [name, layer] of Object.entries(result.layers || {}).slice(0, 12)) {
    if (!layer || typeof layer !== 'object') continue
    layers[text(name, 20)] = {
      score: number(layer.score), aiScore: number(layer.aiScore), available: layer.available ? true : undefined,
      results: Array.isArray(layer.results) && layer.results.length
        ? layer.results.slice(0, 6).map(m => ({ name: text(m?.name, 80), shortName: text(m?.shortName, 50), weight: number(m?.weight), aiScore: number(m?.aiScore) }))
        : undefined,
      signals: Array.isArray(layer.signals)
        ? [...layer.signals].sort((a, b) => !!b?.suspicious - !!a?.suspicious).slice(0, signalsPerLayer).map(s => [text(s?.label, 160), s?.suspicious ? 1 : 0])
        : undefined,
    }
  }
  const cells = result.saliency?.cells
  return {
    kind: text(result.kind, 24), score: number(result.score), sha256: /^[0-9a-f]{64}$/.test(result.sha256) ? result.sha256 : undefined,
    band: { lo: number(result.band?.lo), hi: number(result.band?.hi), label: text(result.band?.label, 20) },
    verdict: {
      level: text(result.verdict?.level, 24), line1: text(result.verdict?.line1, 100), emoji: text(result.verdict?.emoji, 4),
      color: /^#[0-9a-f]{6}$/i.test(result.verdict?.color) ? result.verdict.color : undefined,
    },
    confidence: text(result.confidence, 12), degraded: !!result.degraded, degradedReason: text(result.degradedReason, 200),
    imageDimensions: result.imageDimensions ? { width: number(result.imageDimensions.width), height: number(result.imageDimensions.height) } : undefined,
    analyzedAt: number(result.analyzedAt), animated: result.animated ? true : undefined,
    temporal: result.temporal ? { noiseSpread: number(result.temporal.noiseSpread), textureSpread: number(result.temporal.textureSpread) } : undefined,
    saliency: Array.isArray(cells) ? { grid: 8, cells: cells.slice(0, 64).map(v => Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100)) } : undefined,
    layers,
  }
}

export function packReport(result, now = Date.now()) {
  for (const signals of [12, 6, 3, 1]) {
    const id = deflateRawSync(JSON.stringify({ at: now, r: slim(result, signals) }), { level: 9 }).toString('base64url')
    if (id.length <= MAX_LENGTH) return id
  }
  throw new Error('The report is too large to share')
}

/** The report inside a link, or null when the link is damaged or older than seven days. */
export function openReport(id, now = Date.now()) {
  try {
    if (typeof id !== 'string' || id.length > MAX_LENGTH) return null
    const { at, r } = JSON.parse(inflateRawSync(Buffer.from(id, 'base64url'), { maxOutputLength: 200_000 }).toString())
    if (!Number.isFinite(at) || at > now + DAY || now - at > REPORT_DAYS * DAY || !Number.isFinite(r?.score)) return null
    for (const layer of Object.values(r.layers || {})) {
      layer.signals = (layer.signals || []).map(([label, suspicious]) => ({ label, suspicious: !!suspicious, why: explainSignal(label) }))
      layer.results ||= []
    }
    if (r.saliency) r.saliency.cells = r.saliency.cells.map(v => v / 100)
    return { ...r, createdAt: at, expiresAt: at + REPORT_DAYS * DAY }
  } catch {
    return null
  }
}
