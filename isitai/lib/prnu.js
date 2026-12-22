// Grain and compression.
//
//  1. Grain: a camera sensor adds fine noise to every part of a photo. We take away the smooth picture and
//     measure what is left, and how evenly it is spread. A part with much less of it was often pasted or painted in.
//  2. JPEG tables: every JPEG says how strongly it was compressed. Cameras and Photoshop write tables of
//     their own; most other software uses the standard ones.

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }
function sig(label, suspicious) { return { label, suspicious: !!suspicious } }

// ─── High-pass PRNU residual ─────────────────────────────────────────────────
/**
 * Compute a per-pixel PRNU-style residual map: I minus a normalized 5-tap
 * local average (denoised by local variance, Wiener-style), on luminance.
 * Returns { resid: Float32Array(S*S), rms, grid: region RMS array }.
 */
export function prnuResidualMap(gray, S) {
  const resid = new Float32Array(S * S)
  // 5x5 box mean + local variance via separable prefix sums
  const mean = new Float32Array(S * S)
  const varr = new Float32Array(S * S)
  // integral images
  const ii = new Float64Array((S + 1) * (S + 1))
  const ii2 = new Float64Array((S + 1) * (S + 1))
  const idx = (x, y) => (y + 1) * (S + 1) + (x + 1)
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const v = gray[y * S + x]
    ii[idx(x, y)] = v + ii[idx(x - 1, y)] + ii[idx(x, y - 1)] - ii[idx(x - 1, y - 1)]
    ii2[idx(x, y)] = v * v + ii2[idx(x - 1, y)] + ii2[idx(x, y - 1)] - ii2[idx(x - 1, y - 1)]
  }
  const r = 2
  let sumSq = 0, cnt = 0
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const x0 = Math.max(0, x - r), x1 = Math.min(S - 1, x + r)
    const y0 = Math.max(0, y - r), y1 = Math.min(S - 1, y + r)
    const area = (x1 - x0 + 1) * (y1 - y0 + 1)
    const s = ii[idx(x1, y1)] - ii[idx(x0 - 1, y1)] - ii[idx(x1, y0 - 1)] + ii[idx(x0 - 1, y0 - 1)]
    const s2 = ii2[idx(x1, y1)] - ii2[idx(x0 - 1, y1)] - ii2[idx(x1, y0 - 1)] + ii2[idx(x0 - 1, y0 - 1)]
    const m = s / area
    const v = Math.max(s2 / area - m * m, 0)
    mean[y * S + x] = m
    varr[y * S + x] = v
  }
  const sigma2 = medianVar(varr) || 1e-9
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = y * S + x
    const v = varr[i]
    const w = v / (v + sigma2 * 0.25) // Wiener weight: keep true noise, kill structure
    const d = (gray[i] - mean[i]) * w
    resid[i] = d
    sumSq += d * d; cnt++
  }
  const rms = Math.sqrt(sumSq / cnt)
  return { resid, rms }
}

function medianVar(arr) {
  const step = Math.max(1, Math.floor(arr.length / 4096))
  const sample = []
  for (let i = 0; i < arr.length; i += step) sample.push(arr[i])
  sample.sort((a, b) => a - b)
  return sample[Math.floor(sample.length / 2)]
}

/** Region-level PRNU consistency: split residual map into an R×R grid,
 *  compute per-region RMS, return coefficient of variation + the raw grid
 *  (used later for the localization heatmap). */
export function prnuConsistency(resid, S, R = 4) {
  const cell = Math.floor(S / R)
  const grid = new Float64Array(R * R)
  for (let gy = 0; gy < R; gy++) for (let gx = 0; gx < R; gx++) {
    let s = 0, c = 0
    for (let y = gy * cell; y < (gy + 1) * cell; y++) for (let x = gx * cell; x < (gx + 1) * cell; x++) {
      const v = resid[y * S + x]; s += v * v; c++
    }
    grid[gy * R + gx] = Math.sqrt(s / Math.max(c, 1))
  }
  let m = 0
  for (let i = 0; i < grid.length; i++) m += grid[i]
  m /= grid.length
  let v = 0
  for (let i = 0; i < grid.length; i++) v += (grid[i] - m) ** 2
  v /= grid.length
  return { grid: Array.from(grid), R, mean: m, cv: m > 0 ? Math.sqrt(v) / m : 0 }
}

// ─── Quantization-table analysis (double compression) ────────────────────────
/** Parse all DQT segments from a JPEG buffer. Returns array of { id, precision, table[64] }. */
export function parseDqtSegments(buf) {
  const out = []
  try {
    if (!(buf[0] === 0xff && buf[1] === 0xd8)) return out
    let off = 2
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) break
      const marker = buf[off + 1]
      if (marker === 0xda) break // SOS — entropy-coded data follows
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
      const len = (buf[off + 2] << 8) | buf[off + 3]
      if (marker === 0xdb) {
        let p = off + 4
        const end = off + 2 + len
        while (p < end) {
          const pq = buf[p++]
          const prec = pq >> 4
          const id = pq & 0x0f
          const n = prec === 1 ? 128 : 64 // bytes
          const table = []
          for (let i = 0; i < 64; i++) {
            table.push(prec === 1 ? (buf[p + 2 * i] << 8) | buf[p + 2 * i + 1] : buf[p + i])
          }
          out.push({ id, precision: prec, table })
          p += n
        }
      }
      off += 2 + len
    }
  } catch { /* best-effort */ }
  return out
}

// The tables from the JPEG standard, in the zigzag order they have in a file.
const STANDARD = [
  [16, 11, 12, 14, 12, 10, 16, 14, 13, 14, 18, 17, 16, 19, 24, 40, 26, 24, 22, 22, 24, 49, 35, 37, 29, 40, 58, 51, 61, 60, 57, 51, 56, 55, 64, 72, 92, 78, 64, 68, 87, 69, 55, 56, 80, 109, 81, 87, 95, 98, 103, 104, 103, 62, 77, 113, 121, 112, 100, 120, 92, 101, 103, 99],
  [17, 18, 18, 24, 21, 24, 47, 26, 26, 47, 99, 66, 56, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99],
]
const scaled = (table, quality) => {
  const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - quality * 2
  return table.map(v => clamp(Math.floor((v * scale + 50) / 100), 1, 255))
}

/** { quality } for the standard tables, { custom: true } for others, null when there are none. */
export function describeJpegTables(tables) {
  const first = tables[0]?.table
  if (!first || first.length !== 64) return null
  for (let quality = 100; quality >= 1; quality--) {
    if (scaled(STANDARD[0], quality).every((v, i) => v === first[i])) return { quality }
  }
  return { custom: true }
}

/** Grain in the middle of the picture, at its own resolution. Below zero speaks for a camera, above zero against it. */
export function analyzeNoise(gray, S) {
  const signals = []
  let score = 0
  const { resid, rms } = prnuResidualMap(gray, S)
  const strength = rms * 255
  if (strength < 0.35) {
    signals.push(sig(`Almost no grain (${strength.toFixed(2)} of 255)`, true)); score += 18
  } else if (strength > 1.2) {
    signals.push(sig(`Grain or fine texture throughout (${strength.toFixed(2)} of 255)`, false)); score -= 10
  } else {
    signals.push(sig(`Little grain (${strength.toFixed(2)} of 255), as after strong compression or noise reduction`, false))
  }
  const spread = prnuConsistency(resid, S, 4)
  return { score: clamp(score, -40, 45), signals, confidence: Math.abs(score) >= 10 ? 'medium' : 'low', grain: +strength.toFixed(3), spread: +spread.cv.toFixed(3) }
}

/** Per region of the whole picture: how much grain it has, and how hard its 8 px block edges are. For the heatmap. */
export function regionMaps(gray, S) {
  const { resid } = prnuResidualMap(gray, S)
  const { grid, R } = prnuConsistency(resid, S, 8)
  const B = S / 8
  const blockEnergy = []
  for (let by = 0; by < B; by++) for (let bx = 0; bx < B; bx++) {
    let sum = 0
    for (let y = by * 8; y < (by + 1) * 8; y++) if (bx > 0) sum += Math.abs(gray[y * S + bx * 8] - gray[y * S + bx * 8 - 1])
    blockEnergy.push(sum / 8)
  }
  return { prnuGrid: grid, prnuR: R, blockEnergy, blockB: B }
}
