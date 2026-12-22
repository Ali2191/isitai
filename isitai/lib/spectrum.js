// The 2D frequency spectrum used by several checks.
import FFT from 'fft.js'

const plans = new Map()
function planFor(size) {
  if (!plans.has(size)) plans.set(size, new FFT(size))
  return plans.get(size)
}

/**
 * Magnitudes of the 2D Fourier transform of an S×S picture (S a power of two), without its average
 * brightness. The strength at horizontal frequency u and vertical frequency v is at [v * S + u];
 * frequencies above S/2 are the negative ones.
 */
export function magnitudeSpectrum(gray, S) {
  const plan = planFor(S)
  const line = new Float64Array(2 * S), out = new Float64Array(2 * S)
  const re = new Float64Array(S * S), im = new Float64Array(S * S)
  let mean = 0
  for (let i = 0; i < S * S; i++) mean += gray[i]
  mean /= S * S
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) { line[2 * x] = gray[y * S + x] - mean; line[2 * x + 1] = 0 }
    plan.transform(out, line)
    for (let u = 0; u < S; u++) { re[y * S + u] = out[2 * u]; im[y * S + u] = out[2 * u + 1] }
  }
  const magnitude = new Float64Array(S * S)
  for (let u = 0; u < S; u++) {
    for (let y = 0; y < S; y++) { line[2 * y] = re[y * S + u]; line[2 * y + 1] = im[y * S + u] }
    plan.transform(out, line)
    for (let v = 0; v < S; v++) magnitude[v * S + u] = Math.hypot(out[2 * v], out[2 * v + 1])
  }
  return magnitude
}

/** Average strength in rings around the centre. The rings get wider with frequency, in equal steps of log(frequency). */
export function radialProfile(gray, S, rings = 12) {
  const magnitude = magnitudeSpectrum(gray, S)
  const sums = new Float64Array(rings), counts = new Int32Array(rings)
  for (let v = 0; v < S; v++) for (let u = 0; u < S; u++) {
    const r = Math.hypot(Math.min(u, S - u), Math.min(v, S - v))
    if (r < 1 || r > S / 2) continue
    const ring = Math.min(rings - 1, Math.floor(Math.log2(r) / Math.log2(S / 2) * rings))
    sums[ring] += magnitude[v * S + u]; counts[ring]++
  }
  const profile = []
  for (let ring = 0; ring < rings; ring++) {
    if (counts[ring]) profile.push({ frequency: 2 ** ((ring + 0.5) / rings * Math.log2(S / 2)), strength: sums[ring] / counts[ring] })
  }
  return profile
}

/** How fast strength falls with frequency: strength ∝ 1 / frequency^β. Photographs are close to β = 1. */
export function decayExponent(profile) {
  let n = 0, sx = 0, sy = 0, sxy = 0, sxx = 0
  for (const { frequency, strength } of profile) {
    const x = Math.log(frequency), y = Math.log(Math.max(strength, 1e-9))
    n++; sx += x; sy += y; sxy += x * y; sxx += x * x
  }
  return n < 3 ? null : -(n * sxy - sx * sy) / (n * sxx - sx * sx)
}
