// Repeating patterns. The layers that enlarge a picture inside a generator, and AI upscalers, can leave a
// faint grid with a fixed distance between its lines. In the frequency spectrum such a grid is a row of
// sharp points at exact positions, which photographs do not have.
import { magnitudeSpectrum } from './spectrum.js'

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

export const PATTERNS = [
  { id: 'grid-4', period: 4, name: 'Upsampling checkerboard', family: 'GANs and simple upscalers' },
  { id: 'grid-8', period: 8, name: '8 px decoder grid', family: 'latent diffusion decoders and upscalers' },
  { id: 'grid-16', period: 16, name: '16 px patch grid', family: 'transformer models that work in patches' },
  { id: 'grid-32', period: 32, name: '32 px tile grid', family: 'decoders and tiled upscalers' },
]

/** How far the point at (u, v) stands out from what is around it. */
function prominence(magnitude, S, u, v) {
  const at = (x, y) => magnitude[((y + S) % S) * S + ((x + S) % S)]
  const around = []
  for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= 2) around.push(at(u + dx, v + dy))
  }
  around.sort((a, b) => a - b)
  return at(u, v) / Math.max(around[around.length >> 1], 1e-9)
}

/**
 * @param {Float32Array} gray brightness from 0 to 1 of an S×S piece of the picture at its own resolution
 * @param {{ jpeg?: boolean }} options JPEG has an 8 px grid of its own, which says nothing about generators
 */
export function matchGeneratorFingerprints(gray, S = 256, { jpeg = false } = {}) {
  const magnitude = magnitudeSpectrum(gray, S)
  const matches = []
  for (const pattern of PATTERNS) {
    if (jpeg && pattern.period <= 8) continue
    const step = S / pattern.period
    // Harmonics that a finer grid would also have do not count for this one.
    const harmonics = [1, 3, 5].filter(n => n * step < S / 2)
    if (!harmonics.length) harmonics.push(1)
    const across = median(harmonics.map(n => prominence(magnitude, S, n * step, 0)))
    const down = median(harmonics.map(n => prominence(magnitude, S, 0, n * step)))
    const ratio = Math.min(across, down)
    if (ratio >= 8) {
      matches.push({
        id: pattern.id, name: pattern.name, family: pattern.family, periodPx: pattern.period,
        strength: +clamp((ratio - 6) / 18, 0, 1).toFixed(2), detail: `${ratio.toFixed(0)}× its surroundings`,
      })
    }
  }
  matches.sort((a, b) => b.strength - a.strength)
  if (!matches.length) {
    return { score: -4, matches, signals: [{ label: 'No repeating grid in the picture', suspicious: false }], confidence: 'none' }
  }
  return {
    score: clamp(Math.round(matches.slice(0, 2).reduce((sum, match) => sum + 14 + match.strength * 20, 0)), 0, 60),
    matches,
    signals: matches.map(match => ({ label: `Repeating grid every ${match.periodPx} px (${match.detail}), as left by ${match.family}`, suspicious: true })),
    confidence: matches[0].strength > 0.5 ? 'medium' : 'low',
  }
}

function median(values) { return [...values].sort((a, b) => a - b)[values.length >> 1] }
