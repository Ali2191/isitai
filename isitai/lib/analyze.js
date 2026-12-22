// ─── Shared server-side analysis pipeline for isitai ────────────────────────
// Used by /api/detect (uploads + URLs), /api/video (keyframes) and /api/report.
// Layers: dimensions → JPEG structure → EXIF/XMP/IPTC/C2PA/SynthID metadata →
// pixel forensics (FFT/noise/blocks) → PRNU + double-compression → generator
// fingerprint matching → cross-modal temporal consistency (GIF/video) →
// anatomy → region saliency map → multi-provider model ensemble (HF Inference
// + Replicate + fal.ai with circuit breakers, fused by weighted rank-average)
// → Platt calibration + abstain tier learned from real user feedback.

import { inflateSync } from 'node:zlib'
import sharp from 'sharp'
import exifr from 'exifr'
import { radialProfile, decayExponent } from './spectrum.js'
import { MAX_BYTES } from './fetchImage.js'
import { hashImage, cacheGet, cacheSet } from './cache.js'
import { explainSignal } from './signals.js'
import { analyzeNoise, regionMaps, parseDqtSegments, describeJpegTables } from './prnu.js'
import { analyzeAnatomy } from './anatomy.js'
import { buildSaliencyMap } from './saliency.js'
import { analyzeAnimatedGif } from './gifDetect.js'
import { matchGeneratorFingerprints } from './fingerprints.js'
import { temporalConsistency } from './temporal.js'
import { sha256, recordVerdict, getVerdictHistory } from './registry.js'
import { getActiveCalibration, applyCorrection } from './calibration.js'
import { callProvider, activeProviders } from './providers.js'
import { combineModelScores, calibrateScore, shouldAbstain, ABSTAIN_VERDICT } from './fusion.js'

// ─── helpers ─────────────────────────────────────────────────────────────────
export function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }

function medianOf(arr) {
  const a = [...arr].sort((x, y) => x - y)
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ])
}

function sig(label, suspicious) { return { label, suspicious: !!suspicious } }

// ─── 1. Dimensions ───────────────────────────────────────────────────────────
export function analyzeDimensions(width, height) {
  if (!width || !height) return { score: 0, signals: [], confidence: 'none' }
  const signals = []
  let s = 0

  const aiSizes = [
    { w: 512, h: 512, label: 'SD 1.x standard', c: 'high' },
    { w: 768, h: 768, label: 'SD high-res', c: 'high' },
    { w: 1024, h: 1024, label: 'SDXL / DALL-E square', c: 'high' },
    { w: 1024, h: 1792, label: 'DALL-E 3 portrait', c: 'high' },
    { w: 1792, h: 1024, label: 'DALL-E 3 landscape', c: 'high' },
    { w: 1344, h: 768, label: 'Midjourney landscape', c: 'high' },
    { w: 768, h: 1344, label: 'Midjourney portrait', c: 'high' },
    { w: 1216, h: 832, label: 'Midjourney wide', c: 'medium' },
    { w: 832, h: 1216, label: 'Midjourney tall', c: 'medium' },
    { w: 512, h: 768, label: 'SD portrait', c: 'medium' },
    { w: 768, h: 512, label: 'SD landscape', c: 'medium' },
    { w: 1008, h: 1776, label: 'Flux portrait', c: 'high' },
    { w: 1776, h: 1008, label: 'Flux landscape', c: 'high' },
    { w: 1152, h: 896, label: 'SDXL aspect variant', c: 'medium' },
    { w: 896, h: 1152, label: 'SDXL aspect variant', c: 'medium' },
    { w: 1536, h: 1024, label: 'Common diffusion 3:2', c: 'medium' },
    { w: 1024, h: 1536, label: 'Common diffusion 2:3', c: 'medium' },
  ]

  const exact = aiSizes.find(z => z.w === width && z.h === height)
  if (exact) {
    signals.push(sig(`Exact match: ${exact.label} (${width}×${height})`, true))
    s += exact.c === 'high' ? 55 : 35
  } else {
    const m128 = width % 128 === 0 && height % 128 === 0
    const m64 = width % 64 === 0 && height % 64 === 0
    if (m128) { signals.push(sig('Multiples of 128 — common AI output size', true)); s += 20 }
    else if (m64) { signals.push(sig('Multiples of 64 — possible AI output', true)); s += 10 }
    else { signals.push(sig(`Irregular dimensions — real camera pattern (${width}×${height})`, false)); s -= 8 }
  }

  // Generator aspect-ratio presets (approximate)
  const ratios = [
    { r: 13 / 9, label: 'Midjourney 13:9 ultrawide', pts: 12 },
    { r: 9 / 13, label: 'Midjourney 9:13', pts: 12 },
    { r: 4 / 3, label: '4:3 generator default', pts: 6 },
    { r: 3 / 4, label: '3:4 generator default', pts: 6 },
    { r: 1, label: 'Square canvas — most common generator default', pts: 8 },
  ]
  if (!exact) {
    const ar = width / height
    const hit = ratios.find(x => Math.abs(ar - x.r) / x.r < 0.01)
    if (hit && width >= 512) { signals.push(sig(`Aspect ratio ${hit.label}`, true)); s += hit.pts }
  }

  const mp = (width * height) / 1_000_000
  if (mp > 12) { signals.push(sig(`${Math.round(mp)}MP — high-res camera photo`, false)); s -= 12 }
  if (mp < 0.15) { s += 5; signals.push(sig('Very low resolution — upscaled or thumbnail-scale', true)) }

  return {
    score: clamp(s, 0, 90),
    signals,
    confidence: exact ? 'high' : s > 15 ? 'medium' : 'low',
    dimensions: `${width}×${height}`,
  }
}

// ─── 2. JPEG container structure ─────────────────────────────────────────────
function analyzeJpegStructure(buf) {
  const signals = []
  let s = 0
  try {
    if (!(buf[0] === 0xff && buf[1] === 0xd8)) return { score: 0, signals, confidence: 'none' }
    let off = 2
    let sosFound = false
    const tables = {}
    let hasExifApp1 = false, hasXmpApp1 = false, hasIcc = false, hasC2pa = false, hasPhotoshop = false
    while (off + 4 <= buf.length && !sosFound) {
      if (buf[off] !== 0xff) break
      const marker = buf[off + 1]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
      const len = (buf[off + 2] << 8) | buf[off + 3]
      const seg = buf.subarray(off + 4, off + 2 + len)
      const str = seg.subarray(0, Math.min(seg.length, 40)).toString('latin1')
      if (marker === 0xda) sosFound = true
      else if (marker === 0xdd) tables.dri = true
      else if (marker === 0xe1) {
        if (str.startsWith('Exif')) hasExifApp1 = true
        else if (str.startsWith('http://ns.adobe.com/xap')) hasXmpApp1 = true
        else if (str.includes('c2pa')) hasC2pa = true
      } else if (marker === 0xe2) {
        if (str.includes('ICC_PROFILE')) hasIcc = true
        else if (str.includes('jumb')) hasC2pa = true // JUMBF box = C2PA manifest store
      } else if (marker === 0xed) {
        if (str.includes('Photoshop 3.0')) hasPhotoshop = true
      }
      off += 2 + len
    }

    if (hasIcc) { signals.push(sig('ICC color profile embedded — editors/cameras write these', false)); s -= 6 }
    if (hasExifApp1) { signals.push(sig('APP1 EXIF segment present', false)); s -= 3 }
    if (hasXmpApp1) { signals.push(sig('XMP packet present — inspect tags for generator identity', false)); s -= 2 }
    if (hasPhotoshop) { signals.push(sig('Adobe Photoshop resource block present', false)); s -= 4 }
    if (hasC2pa) { signals.push(sig('C2PA manifest store located in the file', false)); s -= 5 }
    if (tables.dri) { signals.push(sig('Restart markers, which cameras often write', false)); s -= 5 }
    const saved = describeJpegTables(parseDqtSegments(buf))
    if (saved?.custom) { signals.push(sig('Its own quantization tables, as cameras and Photoshop write', false)); s -= 8 }
    else if (saved) signals.push(sig(`Saved by a standard JPEG library at quality ${saved.quality}, as apps, websites and AI tools do`, false))
  } catch { /* structure analysis is best-effort */ }
  return { score: clamp(s, -20, 25), signals, confidence: signals.length ? 'medium' : 'none' }
}

// ─── 3. Metadata: EXIF + XMP + IPTC + C2PA + SynthID ─────────────────────────
const AI_TOOLS = [
  ['Stable Diffusion', /stable[ -]?diffusion|sd-?webui|automatic1111|invokeai|comfyui|novelai|fooocus/i],
  ['Midjourney', /midjourney/i], ['DALL·E', /dall[·-]?e\b/i], ['OpenAI', /openai|gpt-?image|\bsora\b|chatgpt/i],
  ['Adobe Firefly', /adobe[ _]firefly|\bfirefly\b/i], ['Google AI', /\bgemini\b|\bimagen\b|made with google ai|google generative ai|\bveo\b/i],
  ['FLUX', /flux\.?[12]|flux-(dev|pro|schnell)|black forest labs/i], ['Leonardo', /leonardo\.?ai/i], ['Ideogram', /ideogram/i],
  ['Runway', /runwayml|runway gen/i], ['Grok', /grok[ -]?imagine|aurora[ -]?xai/i], ['Recraft', /recraft/i], ['Seedream', /seedream|seededit/i],
  ['NightCafe', /nightcafe/i], ['Playground', /playground ?ai/i], ['Craiyon', /craiyon/i], ['Pika', /pika ?labs/i], ['Luma', /luma ?(dream|ai)/i],
  ['Hunyuan', /hunyuan/i], ['Qwen', /qwen-?image/i],
]

export function scanTextForAiTools(text) {
  if (!text) return null
  return AI_TOOLS.find(([, pattern]) => pattern.test(text))?.[0] || null
}

/** The text that generators write into a PNG: the prompt and its settings. */
export function readPngText(buffer) {
  const texts = {}
  if (buffer.length < 24 || buffer.readUInt32BE(0) !== 0x89504e47) return texts
  for (let at = 8; at + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(at), type = buffer.toString('latin1', at + 4, at + 8)
    if (at + 12 + length > buffer.length || type === 'IEND') break
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const body = buffer.subarray(at + 8, at + 8 + length)
      const end = body.indexOf(0)
      const name = body.toString('latin1', 0, Math.max(end, 0))
      let value = body.subarray(end + 1)
      try {
        if (type === 'zTXt') value = inflateSync(value.subarray(1), { maxOutputLength: 1_000_000 })
        if (type === 'iTXt') {
          const packed = value[0] === 1
          value = value.subarray(2)
          value = value.subarray(value.indexOf(0) + 1)
          value = value.subarray(value.indexOf(0) + 1)
          if (packed) value = inflateSync(value, { maxOutputLength: 1_000_000 })
        }
        if (name) texts[name] = value.toString('utf8').slice(0, 20_000)
      } catch { /* a damaged chunk says nothing */ }
    }
    at += 12 + length
  }
  return texts
}

/** The generator that wrote its settings into a PNG, if there is one. */
export function generatorFromPng(texts) {
  if (/\bSteps: \d+.*\bSampler: /s.test(texts.parameters || '')) return 'Stable Diffusion'
  if (texts.workflow || (texts.prompt && /"class_type"/.test(texts.prompt))) return 'ComfyUI'
  if (texts['invokeai_metadata'] || texts['sd-metadata'] || texts.Dream) return 'InvokeAI'
  if (/NovelAI/i.test(texts.Software || texts.Title || '')) return 'NovelAI'
  return scanTextForAiTools(['Software', 'Source', 'Author', 'Comment', 'Description', 'Title', 'Creator'].map(name => texts[name]).filter(Boolean).join('\n'))
}

async function analyzeMetadata(buffer, format) {
  const signals = []
  let rawScore = 0, eq = 0
  let foundAITool = null
  let c2paInfo = null
  let synthId = false
  let gligen = false

  // ── EXIF via exifr ──
  let exif = null
  try {
    exif = await withTimeout(
      exifr.parse(buffer, { tiff: true, exif: true, gps: true, xmp: true, iptc: true, icc: true }),
      4000, 'EXIF parse'
    )
  } catch { exif = null }

  if (!exif || Object.keys(exif).length === 0) {
    signals.push(sig('No EXIF data', true))
    rawScore += 50
  } else {
    const swAll = [exif.Software, exif.software, exif.CreatorTool, exif.ProcessorSoftware,
      exif.ImageEditor, exif.DigitalCamera, exif.Writer].filter(Boolean).join(' · ')
    foundAITool = scanTextForAiTools(swAll)
    if (foundAITool) {
      signals.push(sig(`AI tool: ${exif.Software || exif.CreatorTool || foundAITool}`, true)); rawScore += 95; eq += 60
    } else if (swAll) {
      signals.push(sig(`Software: ${swAll.slice(0, 60)}`, false)); eq += 15
    } else {
      signals.push(sig('No software field', true)); rawScore += 12; eq += 5
    }

    const hasCamera = !!(exif.Make || exif.Model)
    if (hasCamera) {
      signals.push(sig(`${[exif.Make, exif.Model].filter(Boolean).join(' ')}`, false)); rawScore = Math.max(0, rawScore - 20); eq += 25
    } else {
      signals.push(sig('No camera data', true)); rawScore += 18; eq += 8
    }

    if (exif.latitude != null && exif.longitude != null) {
      signals.push(sig(`GPS coordinates recorded`, false)); rawScore = Math.max(0, rawScore - 8); eq += 15
    } else if (exif.GPSInfo || exif.GPSLatitude) {
      signals.push(sig('GPS recorded', false)); rawScore = Math.max(0, rawScore - 8); eq += 15
    } else {
      signals.push(sig('No GPS', true)); rawScore += 8; eq += 5
    }

    if (exif.LensModel) { signals.push(sig(`${exif.LensModel}`, false)); rawScore = Math.max(0, rawScore - 5); eq += 12 }
    else if (exif.FocalLength) { signals.push(sig(`${exif.FocalLength}mm lens`, false)); rawScore = Math.max(0, rawScore - 5); eq += 12 }
    else { signals.push(sig('No lens data', true)); rawScore += 7; eq += 3 }

    if (exif.DateTimeOriginal) { signals.push(sig(`Shot ${new Date(exif.DateTimeOriginal).toLocaleDateString()}`, false)); rawScore = Math.max(0, rawScore - 5); eq += 10 }
    else if (exif.CreateDate) { signals.push(sig(`Created ${new Date(exif.CreateDate).toLocaleDateString()}`, false)); rawScore = Math.max(0, rawScore - 3); eq += 6 }
    else { signals.push(sig('No timestamp', true)); rawScore += 6; eq += 2 }

    if (exif.ExposureTime || exif.ShutterSpeedValue) { signals.push(sig(`Exposure ${exif.ExposureTime ?? exif.ShutterSpeedValue}s`, false)); eq += 8 }
    if (exif.FNumber || exif.ApertureValue) { signals.push(sig(`Aperture f/${exif.FNumber ?? exif.ApertureValue}`, false)); eq += 8 }
    if (exif.ISO) { signals.push(sig(`ISO ${exif.ISO}`, false)); eq += 8 }
    if (exif.Orientation) { signals.push(sig('Orientation tag', false)); eq += 4 }
    if (exif.ColorSpace) { signals.push(sig(`Color space tag (${typeof exif.ColorSpace === 'number' ? (exif.ColorSpace === 1 ? 'sRGB' : exif.ColorSpace === 2 ? 'AdobeRGB' : 'uncalibrated') : exif.ColorSpace})`, false)); eq += 4 }
    if (exif.MakerNote) { signals.push(sig('MakerNote present — only camera firmware writes these', false)); rawScore = Math.max(0, rawScore - 10); eq += 15 }
    if (exif.UniqueCameraModel || exif.SerialNumber) { signals.push(sig('Unique Camera ID embedded', false)); eq += 10 }
  }

  // ── XMP / IPTC keyword scan over raw bytes (works even when exifr misses) ──
  const latin = buffer.toString('latin1')
  const lower = latin.toLowerCase()

  // Settings that generators write into a PNG
  const fromPng = generatorFromPng(readPngText(buffer))
  if (fromPng && !foundAITool) {
    signals.push(sig(`AI tool: ${fromPng} (settings saved in the file)`, true)); rawScore += 95; eq += 60; foundAITool = fromPng
  }

  // The IPTC term for "made by a trained model", which OpenAI, Adobe, Google and others write
  const composite = lower.includes('compositewithtrainedalgorithmicmedia')
  if (lower.replaceAll('compositewithtrainedalgorithmicmedia', '').includes('trainedalgorithmicmedia')) {
    signals.push(sig('Labelled as made by AI (IPTC digital source type)', true)); rawScore += 90; eq += 50; foundAITool = foundAITool || 'an AI model'
  } else if (composite) {
    signals.push(sig('Labelled as edited with AI (IPTC digital source type)', true)); rawScore += 50; eq += 30
  }

  const xmpIdx = lower.indexOf('<x:xmpmeta')
  if (xmpIdx !== -1) {
    const xmpEnd = lower.indexOf('</x:xmpmeta>', xmpIdx)
    const xmpChunk = latin.slice(xmpIdx, Math.min(xmpEnd === -1 ? Infinity : xmpEnd, xmpIdx + 60_000))
    const written = [...xmpChunk.matchAll(/(?:CreatorTool|softwareAgent|Credit|creator|Software)[^>"]*(?:="([^"]*)"|>([^<]*)<)/gi)].map(m => m[1] || m[2]).join('\n')
    const toolHit = scanTextForAiTools(written)
    if (toolHit && !foundAITool) {
      signals.push(sig(`AI tool: ${toolHit} (XMP)`, true)); rawScore += 90; eq += 50; foundAITool = toolHit
    }
    if (/crs:|camera raw settings/i.test(xmpChunk)) {
      signals.push(sig('Camera Raw settings block', false)); rawScore = Math.max(0, rawScore - 10); eq += 20
    }
    if (/photoshop/i.test(xmpChunk) && !foundAITool) { signals.push(sig('Edited in Adobe Photoshop (XMP history)', false)); eq += 10 }
  }

  // C2PA JUMBF box signature
  if (latin.includes('jumb') && latin.includes('c2pa')) {
    if (!c2paInfo) { signals.push(sig('C2PA content credentials present', false)); eq += 20 }
    c2paInfo = { detected: true }
  }

  // ── Watermark magic strings (documented public markers) ──
  if (/synthid/i.test(metadataPart(latin))) { signals.push(sig('Metadata mentions SynthID, the watermark of Google AI', true)); rawScore += 90; eq += 50; synthId = true }
  if (/gligen/i.test(metadataPart(latin))) { signals.push(sig('Metadata names GLIGEN, an image generator', true)); rawScore += 85; eq += 45; gligen = true }

  // ── TIFF thumbnail heuristic: camera-written EXIF almost always embeds one ──
  if (exif) {
    try {
      const thumb = await withTimeout(exifr.thumbnail(buffer), 3000, 'thumbnail read')
      if (!thumb) {
        signals.push(sig('TIFF thumbnail stripped — generators rewrite EXIF without thumbnails', true))
        rawScore += 8; eq += 4
      } else {
        signals.push(sig('Embedded camera thumbnail intact', false)); eq += 10
      }
    } catch { /* thumbnail unavailable */ }
  }

  const exifWeight = foundAITool || synthId || gligen ? 0.35 : eq >= 60 ? 0.28 : eq >= 35 ? 0.20 : eq >= 15 ? 0.14 : 0.10
  const confidence = foundAITool || synthId || gligen ? 'high' : eq >= 50 ? 'high' : eq >= 25 ? 'medium' : 'low'

  return {
    aiScore: clamp(Math.round(rawScore), 3, 95),
    exifWeight,
    confidence,
    evidenceQuality: eq,
    signals,
    verdict: foundAITool ? 'ai_tool' : synthId ? 'synthid' : hasCameraFlag(exif) ? 'has_camera' : 'no_camera',
    aiTool: foundAITool,
    c2pa: c2paInfo,
    synthId,
    gligen,
    camera: exif ? [exif.Make, exif.Model].filter(Boolean).join(' ') || null : null,
  }
}

/** The start and end of a file, where metadata is. Compressed picture data in between is left out. */
function metadataPart(latin) { return latin.length > 400_000 ? latin.slice(0, 300_000) + latin.slice(-100_000) : latin }

function hasCameraFlag(exif) { return !!(exif && (exif.Make || exif.Model)) }

// ─── 4. Pixels ───────────────────────────────────────────────────────────────
const S = 256

/** A 256×256 piece from the middle of the picture. It is not resized, because that would erase the traces we look for. */
async function decodeMiddle(buffer) {
  const upright = await sharp(buffer).rotate().flatten({ background: '#fff' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
  const { width, height, channels } = upright.info
  let image = sharp(upright.data, { raw: { width, height, channels } })
  image = width >= S && height >= S
    ? image.extract({ left: (width - S) >> 1, top: (height - S) >> 1, width: S, height: S })
    : image.resize(S, S, { fit: 'cover' })
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true })
  return { data, channels: info.channels, gray: brightness(data, info.channels) }
}

/** The whole picture squeezed into 256×256, for the checks that ask where something is. */
async function decodeWhole(buffer) {
  const { data, info } = await sharp(buffer).rotate().flatten({ background: '#fff' }).toColourspace('srgb')
    .resize(S, S, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
  return { data, channels: info.channels, gray: brightness(data, info.channels) }
}

function brightness(data, ch) {
  const gray = new Float32Array(S * S)
  for (let i = 0; i < S * S; i++) gray[i] = (0.299 * data[i * ch] + 0.587 * data[i * ch + 1] + 0.114 * data[i * ch + 2]) / 255
  return gray
}

/** What is left after taking away a 3×3 median: grain, and very fine texture. */
function noiseResidual(gray) {
  let sum = 0, count = 0
  const around = new Float32Array(9)
  for (let y = 1; y < S - 1; y += 2) for (let x = 1; x < S - 1; x += 2) {
    let i = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) around[i++] = gray[(y + dy) * S + x + dx]
    sum += (gray[y * S + x] - medianOf(around)) ** 2; count++
  }
  return Math.sqrt(sum / count)
}

/** Measurements of the middle of a picture. The limits used with them are in scorePixels. */
export function measurePixels({ data, channels: ch, gray }) {
  const profile = radialProfile(gray, S)
  const total = profile.reduce((sum, ring) => sum + ring.strength, 0) || 1e-9
  const high = profile.slice(-4).reduce((sum, ring) => sum + ring.strength, 0) / total

  const size = 16, n = S / size
  const variances = [], edges = []
  for (let by = 0; by < n; by++) for (let bx = 0; bx < n; bx++) {
    let sum = 0, squares = 0, edge = 0
    for (let y = by * size; y < (by + 1) * size; y++) for (let x = bx * size; x < (bx + 1) * size; x++) {
      const v = gray[y * S + x]
      sum += v; squares += v * v
      if (x > 0 && y > 0) edge += Math.abs(v - gray[y * S + x - 1]) + Math.abs(v - gray[(y - 1) * S + x])
    }
    variances.push(squares / 256 - (sum / 256) ** 2); edges.push(edge)
  }
  const edgeMean = edges.reduce((a, b) => a + b, 0) / edges.length
  const edgeSpread = edgeMean ? Math.sqrt(edges.reduce((a, b) => a + (b - edgeMean) ** 2, 0) / edges.length) / edgeMean : 0

  const levels = new Int32Array(256)
  let saturated = 0, clipped = 0, colourful = 0
  for (let i = 0; i < S * S; i++) {
    const r = data[i * ch], g = data[i * ch + 1], b = data[i * ch + 2]
    const most = Math.max(r, g, b), least = Math.min(r, g, b)
    levels[g]++
    if (most > 40 && (most - least) / most > 0.92) saturated++
    if (least >= 254) clipped++
    if (most - least > 12) colourful++
  }
  // Empty levels between used ones mean that the brightness was stretched or reduced to few steps.
  const used = [...levels].map((count, level) => [count, level]).filter(([count]) => count > 0).map(([, level]) => level)
  const range = used.length ? used.at(-1) - used[0] + 1 : 1
  return {
    decay: decayExponent(profile), highShare: high, texture: medianOf(variances), edgeSpread, noise: noiseResidual(gray),
    saturated: saturated / (S * S), clipped: clipped / (S * S), colourful: colourful / (S * S), emptyLevels: 1 - used.length / range, range,
  }
}

/** Photographs pass all of this. Each limit lies outside what a set of ordinary photos measures. */
function scorePixels(m) {
  const signals = []
  let score = 30
  if (m.decay != null && (m.decay < 0.5 || m.decay > 2.1)) {
    signals.push(sig(`Frequency decay exponent β=${m.decay.toFixed(2)}, outside the range of photographs (0.5 to 2.1)`, true)); score += 30
  } else if (m.decay != null) {
    signals.push(sig(`Frequency decay exponent β=${m.decay.toFixed(2)}, as in photographs`, false)); score -= 10
  }
  if (m.noise < 0.0008) { signals.push(sig('No grain at all in the middle of the picture', true)); score += 20 }
  else if (m.noise > 0.003) { signals.push(sig(`Grain and fine texture present (${m.noise.toFixed(4)})`, false)); score -= 8 }
  if (m.range > 100 && m.emptyLevels > 0.5) { signals.push(sig(`${Math.round(m.emptyLevels * 100)}% of the brightness levels are unused, from heavy editing or few colours`, true)); score += 12 }
  if (m.saturated > 0.4) { signals.push(sig(`Extreme colour in ${Math.round(m.saturated * 100)}% of the pixels`, true)); score += 8 }
  if (m.clipped > 0.6) signals.push(sig('Mostly plain white: a document, drawing or cut-out more than a photo', false))
  return { score: clamp(score, 0, 90), signals, confidence: score >= 50 ? 'medium' : 'low', measurements: { decay: +(m.decay ?? 0).toFixed(3), noise: +m.noise.toFixed(4), texture: +m.texture.toFixed(4) } }
}

// ─── 5. Models ───────────────────────────────────────────────────────────────
// Your own worker (see worker/) is asked first, then the models at Hugging Face, Replicate and fal.ai.
// lib/fusion.js combines the answers so that one model that is far off cannot decide alone.

const HF_MODELS = [
  { name: 'haywoodsloan/ai-image-detector-deploy', weight: 0.45, provider: 'huggingface' },
  { name: 'Ateeqq/ai-vs-human-image-detector', weight: 0.35, provider: 'huggingface' },
  { name: 'umm-maybe/AI-image-detector', weight: 0.2, provider: 'huggingface' },
]

/** The models to ask. DETECT_MODELS picks from the built-in list, or names other Hugging Face models. */
export function chosenModels() {
  const providers = activeProviders(), models = []
  if (providers.includes('huggingface')) {
    const wanted = (process.env.DETECT_MODELS || '').split(',').map(name => name.trim()).filter(Boolean)
    if (!wanted.length) models.push(...HF_MODELS)
    for (const name of wanted) {
      const known = HF_MODELS.filter(model => model.name.toLowerCase().includes(name.toLowerCase()))
      if (known.length) models.push(...known)
      else if (name.includes('/')) models.push({ name, weight: 0.3, provider: 'huggingface' })
    }
  }
  if (providers.includes('replicate')) models.push({ name: process.env.REPLICATE_MODEL, weight: 0.4, provider: 'replicate' })
  if (providers.includes('fal')) models.push({ name: process.env.FAL_MODEL, weight: 0.4, provider: 'fal' })
  return models
}

async function callWorkerModel(sendBuffer, timeoutMs) {
  const url = process.env.MODEL_WORKER_URL
  if (!url) return null
  const controller = new AbortController()
  const t = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/classify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(process.env.MODEL_WORKER_TOKEN ? { Authorization: `Bearer ${process.env.MODEL_WORKER_TOKEN}` } : {}),
      },
      body: sendBuffer,
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`worker HTTP ${res.status}`)
    const j = await res.json()
    if (typeof j.aiScore !== 'number') throw new Error('worker: missing aiScore')
    return {
      name: j.model || 'self-hosted-worker',
      shortName: `worker:${(j.model || 'cnndet').split('/').pop()}`,
      weight: Number(process.env.MODEL_WORKER_WEIGHT || 0.5),
      aiScore: Math.round(j.aiScore),
      rawLabels: j.labels || [{ label: 'AI-generated', score: Math.round(j.aiScore) }],
      source: 'worker',
      provider: 'worker',
    }
  } finally {
    clearTimeout(t)
  }
}

export async function runModels(sendBuffer, mimeType) {
  const timeoutMs = Number(process.env.MODEL_TIMEOUT_MS || 12000)
  const models = chosenModels()

  // ── Self-hosted worker first (strongest model, no cold starts) ──
  let workerResult = null, workerFailed = null
  if (process.env.MODEL_WORKER_URL) {
    try {
      workerResult = await withTimeout(callWorkerModel(sendBuffer, timeoutMs + 4000), timeoutMs + 5000, 'worker')
    } catch (e) {
      workerFailed = `worker: ${String(e?.message || e).slice(0, 100)}`
    }
  }

  if (!models.length && !workerResult) {
    return {
      models: [], failed: [workerFailed || 'no model is set up'],
      degraded: true, degradedReason: 'No AI model took part, only the checks of the file and its pixels',
      combined: null, disagreement: false, spread: 0, confidence: 'very_low', fusionMethod: 'none',
    }
  }
  // Fan out across providers; each call handles its own breaker + fallback.
  const results = await Promise.allSettled(models.map(m => callProvider(m, sendBuffer, mimeType, timeoutMs).then(r => ({
        name: m.name,
        shortName: m.name.split('/').pop(),
        weight: m.weight,
        aiScore: r.aiScore,
        rawLabels: r.rawLabels,
        provider: r.provider,
      }))))
  const successful = results.filter(r => r.status === 'fulfilled').map(r => r.value)
  const failed = results.filter(r => r.status === 'rejected').map(r => String(r.reason?.message || r.reason).slice(0, 160))
  if (workerFailed) failed.push(workerFailed)
  if (workerResult) successful.unshift(workerResult)

  if (successful.length === 0) {
    return {
      models: [], failed,
      degraded: true, degradedReason: 'None of the AI models answered, so only the file and its pixels were checked',
      combined: null, disagreement: false, spread: 0, confidence: 'very_low', fusionMethod: 'none',
    }
  }

  // Weighted rank-average fusion (robust to one wildly-off model).
  const { combined, method, spread } = combineModelScores(successful)
  const disagreement = spread > 25
  const variance = successful.reduce((s, m) => s + Math.pow(m.aiScore - combined, 2), 0) / successful.length
  const stdDev = Math.sqrt(variance)
  const silent = results.filter(r => r.status === 'rejected').length
  const confidence = (stdDev < 8 && !silent && method === 'rank-average') ? 'high' : stdDev < 22 ? 'medium' : 'low'

  return {
    models: successful.map(m => ({ name: m.name, shortName: m.shortName, weight: m.weight, aiScore: m.aiScore, provider: m.provider || 'worker' })),
    failed, degraded: silent > 0,
    degradedReason: silent ? `${silent} of the AI models did not answer, the others did` : null,
    combined, disagreement, spread, confidence, fusionMethod: method,
  }
}

// ─── Fusion + uncertainty ────────────────────────────────────────────────────
export function fuse(modelCombined, exif, dim, jpeg, pix, metaSuspicious, noise, anatomy, fingerprints, temporal) {
  const ew = exif?.exifWeight || 0
  const dw = dim?.confidence === 'high' ? 0.12 : dim?.confidence === 'medium' ? 0.06 : 0
  const pw = pix?.confidence === 'high' ? 0.10 : pix?.confidence === 'medium' ? 0.05 : 0
  const jw = jpeg?.signals?.length ? 0.03 : 0
  // PRNU/noise layer: signed −40..+45 → map to 0..100 with modest weight
  const nw = noise?.confidence === 'high' ? 0.10 : noise?.confidence === 'medium' ? 0.06 : 0.02
  const aw = anatomy?.suspicious ? 0.07 : 0
  // Generator fingerprint layer (offline spectral signature DB): only when it
  // actually matched something or explicitly cleared the image.
  const fw = fingerprints && typeof fingerprints.score === 'number'
    ? (fingerprints.confidence === 'medium' ? 0.09 : fingerprints.confidence === 'low' ? 0.06 : 0.02)
    : 0
  // Cross-modal temporal consistency: present only for animated inputs.
  const tw = temporal && typeof temporal.score === 'number' ? 0.10 : 0
  const mw = modelCombined == null ? 0 : Math.max(0.45, 1 - ew - dw - pw - jw - nw - aw - fw - tw)
  const total = mw + ew + dw + pw + jw + nw + aw + fw + tw
  if (total === 0) return 50
  // Map JPEG-structure score (-20..+25) onto 0..100 on a gentle slope
  const jpegNorm = clamp(((jpeg?.score || 0) + 20) * 2.2, 0, 100)
  const noiseNorm = clamp(((noise?.score || 0) + 40) / 85 * 100, 0, 100)
  const anatomyNorm = anatomy?.suspicious ? 82 : 30
  const fpNorm = clamp(50 + (fingerprints?.score || 0) * 0.9, 0, 100)
  const tmpNorm = clamp(50 + (temporal?.score || 0) * 1.5, 0, 100)
  const parts =
    (modelCombined ?? 50) * mw +
    (exif?.aiScore || 0) * ew +
    (dim?.score || 0) * dw +
    (pix?.score || 0) * pw +
    jpegNorm * jw +
    noiseNorm * nw +
    anatomyNorm * aw +
    fpNorm * fw +
    tmpNorm * tw
  let score = Math.round(parts / total)
  // Definitive metadata evidence dominates
  if (metaSuspicious) score = Math.max(score, 92)
  return clamp(score, 1, 99)
}

export function uncertaintyBand(score, modelConfidence, layerConfs, degraded, modelsAvailable) {
  // Wider band when layers disagree/confidence low
  const confRank = { high: 0, medium: 1, low: 2, none: 3, very_low: 3 }
  const worst = [...layerConfs.map(c => confRank[c] ?? 3), modelConfidence ? confRank[modelConfidence] : 3, degraded ? 3 : 0]
  const rank = Math.max(...worst)
  let half = [6, 11, 18, 26][rank]
  if (degraded) half += 8
  if (!modelsAvailable) half += 6 // heuristics-only analysis is inherently less certain
  const lo = clamp(score - half, 0, 100)
  const hi = clamp(score + half, 0, 100)
  return { lo, hi, label: `${lo}–${hi}%`, width: hi - lo }
}

function declaredVerdict(exif) {
  const by = exif.aiTool && exif.aiTool !== 'an AI model' ? ` with ${exif.aiTool}` : ' with AI'
  return { level: 'definitive-ai', emoji: '🤖', color: '#ef4444', line1: `The file itself says it was made${by}` }
}

export function computeVerdict(score, band, degraded, modelsAvailable, hasCamera = false) {
  const overlapUncertain = band.lo < 60 && band.hi >= 38
  if (!modelsAvailable && score >= 60) return { level: 'uncertain', emoji: '🤔', color: '#eab308', line1: 'Leans AI-generated, from the file and its pixels alone' }
  if (!modelsAvailable && hasCamera && score < 38) return { level: 'likely-real', emoji: '✅', color: '#22c55e', line1: 'It has the metadata of a camera photo, and nothing points to AI' }
  if (!modelsAvailable) return { ...ABSTAIN_VERDICT, line1: 'Nothing in the file or its pixels settles it' }
  if (degraded && score >= 60) return { level: 'likely-ai', emoji: '⚠️', color: '#f97316', line1: 'Likely AI-generated (limited evidence)' }
  if (score >= 85 && band.lo >= 78) return { level: 'definitive-ai', emoji: '🤖', color: '#ef4444', line1: 'This image is AI-generated' }
  if (score >= 60) return { level: 'likely-ai', emoji: '⚠️', color: '#f97316', line1: 'This image appears to be AI-generated' }
  if (overlapUncertain) return { level: 'uncertain', emoji: '🤔', color: '#eab308', line1: "We're uncertain about this image" }
  if (score >= 15) return { level: 'likely-real', emoji: '✅', color: '#22c55e', line1: 'This image appears to be real' }
  return { level: 'definitive-real', emoji: '✅', color: '#22c55e', line1: 'This image is a real photograph' }
}

export class UnreadableImageError extends Error {
  constructor() { super('This file could not be read as an image'); this.status = 415 }
}

// ─── Main entry ──────────────────────────────────────────────────────────────
export async function analyzeImage(buffer, mimeType = 'image/jpeg') {
  // Cache lookup (results only — never the image)
  const hash = hashImage(buffer)
  const cached = cacheGet(hash)
  if (cached) return { ...cached, cached: true }

  // Animated GIFs get keyframe sampling + temporal forensics instead of the
  // single-frame pixel path.
  let isAnimatedGif = false
  try {
    const meta = await sharp(buffer).metadata()
    isAnimatedGif = meta.format === 'gif' && (meta.pages || 1) > 1
  } catch { /* fall through */ }
  if (isAnimatedGif) {
    const gifResult = await analyzeAnimatedGifFromBuffer(buffer, hash)
    cacheSet(hash, gifResult)
    recordVerdict(hash, gifResult).catch(() => {})
    return gifResult
  }

  // Models get the picture as it is. Unusual formats are converted first.
  let sendBuffer = buffer
  let imageDimensions = { width: 0, height: 0 }
  let format = mimeType
  try {
    const metadata = await sharp(buffer).metadata()
    imageDimensions = { width: metadata.autoOrient?.width || metadata.width || 0, height: metadata.autoOrient?.height || metadata.height || 0 }
    format = metadata.format || mimeType
    if (metadata.format && !['jpeg', 'jpg', 'png', 'webp'].includes(metadata.format)) {
      sendBuffer = await sharp(buffer).jpeg({ quality: 92 }).toBuffer()
    }
  } catch { /* forward raw bytes */ }

  const dim = analyzeDimensions(imageDimensions.width, imageDimensions.height)
  const jpeg = analyzeJpegStructure(buffer)
  const exif = await analyzeMetadata(buffer, format)

  // New forensic layers: PRNU + double-compression, generator fingerprints,
  // anatomy, saliency map. All share one square 256×256 decode to keep cost bounded.
  let pix = { score: 0, signals: [{ label: 'The pixels could not be read', suspicious: false }], confidence: 'none' }
  let noise = null, anatomy = null, saliency = null, fingerprints = null
  try {
    const middle = await decodeMiddle(buffer)
    pix = scorePixels(measurePixels(middle))
    noise = analyzeNoise(middle.gray, S)
    const native = Math.min(imageDimensions.width, imageDimensions.height) >= S
    fingerprints = native ? matchGeneratorFingerprints(middle.gray, S, { jpeg: format === 'jpeg' }) : null
    const whole = await decodeWhole(buffer)
    anatomy = analyzeAnatomy(whole.gray, S, whole.data, S, S, whole.channels)
    saliency = buildSaliencyMap(whole.gray, S, regionMaps(whole.gray, S))
  } catch (error) {
    if (!imageDimensions.width) throw new UnreadableImageError()
    console.error('image layers failed:', error)
  }

  const models = await runModels(sendBuffer, sendBuffer === buffer ? `image/${format}` : 'image/jpeg')

  const metaSuspicious = !!(exif.aiTool || exif.synthId || exif.gligen) // the file says so itself
  const modelsAvailable = models.models.length > 0
  let score = fuse(models.combined, exif, dim, jpeg, pix, metaSuspicious, noise, anatomy, fingerprints, null)

  // Confidence calibration learned from user-confirmed ground truth (weekly
  // job): bucket corrections first, then Platt scaling of the raw fused score
  // onto empirical P(AI) when ≥40 labelled feedback samples exist.
  const cal = await getActiveCalibration()
  const preCalScore = score
  score = applyCorrection(score, cal)
  const { prob, calibrated } = calibrateScore(score, cal?.platt)

  const band = metaSuspicious ? { lo: 90, hi: 99, label: '90–99%', width: 9 } : uncertaintyBand(score, models.confidence, [exif.confidence, dim.confidence, pix.confidence, noise?.confidence], models.degraded, modelsAvailable)
  let verdict = metaSuspicious ? declaredVerdict(exif) : computeVerdict(score, band, models.degraded, modelsAvailable, exif.verdict === 'has_camera')

  // ── Abstain tier: never force a binary call on ambiguous media ──
  const abstain = cal?.abstain || { low: 0.32, high: 0.55 }
  const abstaining = shouldAbstain(prob, {
    abstain,
    spread: models.spread,
    modelCount: models.models.length,
    degraded: models.degraded || !modelsAvailable,
  }) && !(metaSuspicious || (fingerprints?.matches?.length && fingerprints.matches[0].strength > 0.5))
  if (abstaining) verdict = ABSTAIN_VERDICT

  // Annotate every signal with a plain-language explanation
  const annotate = arr => (arr || []).map(s => ({ ...s, why: explainSignal(s.label) }))
  const layers = {
    models: {
      available: models.models.length > 0,
      degraded: models.degraded,
      reason: models.degradedReason,
      combined: models.combined,
      fusion: models.fusionMethod || 'weighted',
      results: models.models,
      failed: models.failed,
      disagreement: models.disagreement,
      spread: models.spread,
      confidence: models.confidence,
    },
    metadata: { ...exif, signals: annotate(exif.signals) },
    dimensions: { ...dim, signals: annotate(dim.signals) },
    structure: { ...jpeg, signals: annotate(jpeg.signals) },
    pixels: { ...pix, signals: annotate(pix.signals) },
    noise: noise ? { ...noise, signals: annotate(noise.signals) } : undefined,
    fingerprints: fingerprints ? { ...fingerprints, signals: annotate(fingerprints.signals) } : undefined,
    anatomy: anatomy ? { ...anatomy, boxes: anatomy.boxes } : undefined,
  }

  // Reproducible verdicts: how many times has THIS EXACT byte-sequence been
  // analyzed before, and did previous verdicts agree?
  const history = await getVerdictHistory(hash).catch(() => null)

  const result = {
    id: hash.slice(0, 16),
    sha256: hash,
    score,
    probability: Math.round(prob * 100),
    calibrated,
    abstained: abstaining,
    band,
    verdict,
    confidence: models.degraded ? 'low' : models.confidence,
    degraded: models.degraded,
    degradedReason: models.degradedReason,
    combined: models.combined,
    calibration: preCalScore !== score ? { applied: true, before: preCalScore, after: score, platt: calibrated } : { applied: false, platt: calibrated },
    imageDimensions,
    layers,
    saliency: saliency || undefined,
    priorAnalyses: history ? { count: history.count, agreementPct: history.agreementPct, unanimous: history.unanimous } : null,
    cached: false,
    analyzedAt: Date.now(),
    privacy: 'Image was analyzed transiently in memory and discarded. Nothing stored.',
  }

  cacheSet(hash, result)
  recordVerdict(hash, result).catch(() => {})
  return result
}

/** The models' answers for a few frames, averaged per model. */
export async function askAboutFrames(frames) {
  const answers = []
  for (const frame of frames) {
    answers.push(await runModels(frame, 'image/jpeg'))
    if (!answers[0].models.length) return answers[0]
  }
  const good = answers.filter(answer => answer.combined != null)
  const average = values => Math.round(values.reduce((a, b) => a + b, 0) / values.length)
  const names = [...new Set(good.flatMap(answer => answer.models.map(model => model.name)))]
  return {
    ...good[0], combined: average(good.map(answer => answer.combined)), spread: Math.max(...good.map(answer => answer.spread)),
    models: names.map(name => {
      const all = good.flatMap(answer => answer.models.filter(model => model.name === name))
      return { ...all[0], aiScore: average(all.map(model => model.aiScore)) }
    }),
  }
}

// ─── Animated-GIF wrapper (keeps full response shape consistent) ─────────────
async function analyzeAnimatedGifFromBuffer(buffer, hash) {
  const gif = await analyzeAnimatedGif(buffer)
  const exif = await analyzeMetadata(buffer, 'image/gif').catch(() => ({ signals: [], confidence: 'none', aiScore: 0, exifWeight: 0 }))
  // Three frames also go to the AI models, when there are any.
  const picks = [...new Set([0.15, 0.5, 0.85].map(part => Math.floor(part * Math.max((gif.totalFrames || 1) - 1, 0))))]
  const models = await askAboutFrames(await Promise.all(picks.map(page => sharp(buffer, { page }).flatten({ background: '#fff' }).jpeg({ quality: 92 }).toBuffer())))
  const consistency = gif.consistency || null
  const time = clamp(50 + (consistency?.score || 0) * 1.5, 0, 100)
  const own = gif.score * 0.6 + (exif.aiScore || 0) * 0.15 + time * 0.25
  const raw = Math.round(models.combined == null ? own : models.combined * 0.7 + own * 0.3)
  let score = clamp(raw, 1, 99)
  const cal = await getActiveCalibration().catch(() => null)
  const preCalScore = score
  score = applyCorrection(score, cal)
  const { prob, calibrated } = calibrateScore(score, cal?.platt)
  const band = uncertaintyBand(score, models.confidence, ['low'], models.degraded, models.models.length > 0)
  let verdict = exif.aiTool ? declaredVerdict(exif) : computeVerdict(score, band, models.degraded, models.models.length > 0)
  const abstain = cal?.abstain || { low: 0.32, high: 0.55 }
  const abstaining = shouldAbstain(prob, { abstain, spread: models.spread, modelCount: models.models.length, degraded: models.degraded }) && !exif.aiTool
  if (abstaining) verdict = ABSTAIN_VERDICT
  const annotate = arr => (arr || []).map(s => ({ ...s, why: explainSignal(s.label) }))
  return {
    id: hash.slice(0, 16),
    sha256: hash,
    score,
    probability: Math.round(prob * 100),
    calibrated,
    abstained: abstaining,
    band,
    verdict,
    calibration: preCalScore !== score ? { applied: true, before: preCalScore, after: score, platt: calibrated } : { applied: false, platt: calibrated },
    confidence: models.models.length ? models.confidence : 'low',
    degraded: models.degraded,
    degradedReason: models.degradedReason,
    combined: models.combined,
    imageDimensions: { width: gif.width || 0, height: gif.height || 0 },
    animated: true,
    temporal: gif.temporal,
    perFrame: gif.perFrame,
    layers: {
      models: { available: models.models.length > 0, degraded: models.degraded, reason: models.degradedReason, combined: models.combined, results: models.models, failed: models.failed, disagreement: models.disagreement, spread: models.spread, confidence: models.confidence },
      metadata: { ...exif, signals: annotate(exif.signals) },
      dimensions: { score: 50, signals: [] },
      structure: { score: 50, signals: [] },
      pixels: { ...gif, signals: annotate(gif.signals), consistency: undefined },
      temporal: consistency ? { ...consistency, signals: annotate(consistency.signals) } : undefined,
    },
    cached: false,
    analyzedAt: Date.now(),
    privacy: 'Image was analyzed transiently in memory and discarded. Nothing stored.',
  }
}

export { MAX_BYTES, analyzeAnimatedGif, sha256 }
