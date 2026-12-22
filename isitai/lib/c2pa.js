// Reads where a file says it came from: camera data, editing software, and C2PA Content Credentials.
//
// Content Credentials are a signed list of claims in JUMBF boxes. We find the boxes and read the claims
// that matter to people. Whether the signature is valid is a different question, which needs the list of
// trusted issuers; contentcredentials.org/verify answers it, and the result links there.

import exifr from 'exifr'
import { scanTextForAiTools, readPngText, generatorFromPng } from './analyze.js'

function readU32(buf, off) { return buf.length >= off + 4 ? buf.readUInt32BE(off) : NaN }

export function findC2paBoxes(buffer) {
  const found = []
  // PNG: tEXt/iTXt chunk named "c2pa" or eXIf; also the spec's caBX box.
  if (buffer.length > 8 && buffer.readUInt32BE(0) === 0x89504e47) {
    let off = 8
    while (off + 8 <= buffer.length) {
      const len = readU32(buffer, off)
      const type = buffer.toString('latin1', off + 4, off + 8)
      if (!Number.isFinite(len) || len < 0 || off + 12 + len > buffer.length) break
      if (/caBX|iTXt|tEXt/.test(type)) {
        const body = buffer.subarray(off + 8, off + 8 + len)
        if (body.includes(Buffer.from('c2pa')) || body.includes(Buffer.from('jumb'))) {
          found.push({ container: 'png', type, size: body.length })
        }
      }
      off += 12 + len
    }
  }
  // JPEG: SOI + segments; look for APP11 or APP1-with-uuid containing jumb.
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let off = 2
    while (off + 4 <= buffer.length) {
      if (buffer[off] !== 0xff) break
      const marker = buffer[off + 1]
      if (marker === 0xda) break // SOS — stop scanning
      const segLen = buffer.readUInt16BE(off + 2)
      const seg = buffer.subarray(off + 4, off + 4 + Math.max(0, segLen - 2))
      if ((marker === 0xeb /* APP11 */ || marker === 0xe1) && seg.includes(Buffer.from('jumb'))) {
        found.push({ container: 'jpeg', marker: marker.toString(16), size: seg.length })
      }
      off += 2 + segLen
    }
  }
  // WebP / generic: search raw bytes for the JUMBF magic.
  if (!found.length) {
    const idx = buffer.indexOf(Buffer.from('jumb'))
    if (idx >= 0) found.push({ container: 'raw-scan', offset: idx, size: Math.min(4096, buffer.length - idx) })
  }
  return found
}

// Heuristic readable fields from a manifest region: scan JSON blobs inside.
/** The CBOR text at `at`, or null. Claims are stored as CBOR. */
function cborText(buffer, at) {
  const first = buffer[at]
  if (first === undefined || first >> 5 !== 3) return null
  const info = first & 31
  const [length, start] = info < 24 ? [info, at + 1]
    : info === 24 ? [buffer[at + 1], at + 2]
    : info === 25 && at + 3 <= buffer.length ? [buffer.readUInt16BE(at + 1), at + 3] : [Infinity, 0]
  return start + length <= buffer.length ? buffer.toString('utf8', start, start + length) : null
}

/** Every text that follows `key` in the claims. */
function valuesOf(buffer, key) {
  const name = Buffer.concat([Buffer.from([0x60 + key.length]), Buffer.from(key)])
  const found = []
  for (let at = buffer.indexOf(name); at !== -1 && found.length < 50; at = buffer.indexOf(name, at + 1)) {
    let value = cborText(buffer, at + name.length)
    // The generator can also be a map such as {name: "...", version: "..."}, or a list with one of those.
    if (value === null) {
      const inner = buffer.indexOf(Buffer.from('\x64name', 'latin1'), at + name.length)
      if (inner !== -1 && inner - at < name.length + 12) value = cborText(buffer, inner + 5)
    }
    if (value) found.push(value.slice(0, 200))
  }
  return [...new Set(found)]
}

export function readClaims(buffer) {
  const generators = [...valuesOf(buffer, 'claim_generator'), ...valuesOf(buffer, 'claim_generator_info')]
  const sources = valuesOf(buffer, 'digitalSourceType').map(source => source.split('/').pop())
  return {
    generator: generators[0] || null,
    title: valuesOf(buffer, 'dc:title')[0] || null,
    format: valuesOf(buffer, 'dc:format')[0] || null,
    actions: valuesOf(buffer, 'action'),
    agents: valuesOf(buffer, 'softwareAgent'),
    sources: [...new Set(sources)],
  }
}

const AI_SOURCES = /trainedAlgorithmicMedia/i

export async function readProvenance(buffer) {
  const result = {
    fileName: null,
    sizeBytes: buffer.length,
    sha256: null,
    detectedAt: new Date().toISOString(),
    c2pa: { present: false, verified: false, note: 'No C2PA manifest found.' },
    exif: null,
    aiToolSignals: [],
    chain: [],
  }
  const { createHash } = await import('crypto')
  result.sha256 = createHash('sha256').update(buffer).digest('hex')

  try {
    const tags = await exifr.parse(buffer, { xmp: true, iptc: true, ihdr: true })
    if (tags && Object.keys(tags).length) {
      const date = value => { const d = new Date(value ?? NaN); return Number.isNaN(d.getTime()) ? null : d.toISOString() }
      const text = value => (value == null ? null : [].concat(value).map(v => v?.value ?? v).join(', ').slice(0, 200))
      const exif = {
        make: text(tags.Make), model: text(tags.Model), software: text(tags.Software || tags.CreatorTool),
        createTime: date(tags.DateTimeOriginal || tags.CreateDate), modifyTime: date(tags.ModifyDate),
        artist: text(tags.Artist || tags.creator), copyright: text(tags.Copyright || tags.rights),
        lensModel: text(tags.LensModel), gpsPresent: tags.latitude != null, xmpGenerator: text(tags.CreatorTool),
      }
      if (Object.values(exif).some(Boolean)) result.exif = exif
      const tool = scanTextForAiTools([exif.software, exif.xmpGenerator, text(tags.Credit)].filter(Boolean).join('\n'))
      if (tool) result.aiToolSignals.push(`The metadata names an AI tool: ${tool}`)
      if (exif.make || exif.model) result.chain.push({ step: 'Capture', by: [exif.make, exif.model].filter(Boolean).join(' '), at: exif.createTime })
      if (exif.software) result.chain.push({ step: 'Processing', by: exif.software, at: exif.modifyTime })
    }
  } catch { /* no readable metadata */ }

  const generator = generatorFromPng(readPngText(buffer))
  if (generator) {
    result.aiToolSignals.push(`The settings of ${generator} are saved in the file`)
    result.chain.push({ step: 'Generation', by: generator, at: null })
  }

  const boxes = findC2paBoxes(buffer)
  if (boxes.length) {
    const claims = readClaims(buffer)
    result.c2pa = {
      present: true, verified: false, boxes, ...claims, assertions: claims.actions, assertionCount: claims.actions.length,
      verifyUrl: 'https://contentcredentials.org/verify',
      note: 'These are the claims as written in the file. Check the signature at contentcredentials.org/verify.',
    }
    if (claims.generator) result.chain.push({ step: 'Content Credentials', by: claims.generator, at: null })
    const tool = scanTextForAiTools([claims.generator, ...claims.agents].filter(Boolean).join('\n'))
    if (tool) result.aiToolSignals.push(`The Content Credentials name an AI tool: ${tool}`)
    if (claims.sources.some(source => AI_SOURCES.test(source))) result.aiToolSignals.push('The Content Credentials say that AI made or changed this picture')
  } else if (/trainedAlgorithmicMedia/i.test(buffer.toString('latin1'))) {
    result.aiToolSignals.push('The metadata says that AI made or changed this picture (IPTC digital source type)')
  }

  return result
}
