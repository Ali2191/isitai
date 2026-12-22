import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import sharp from 'sharp'
import { photo, withPngText } from './helpers.mjs'

process.env.DATA_DIR = `/tmp/isitai-lib-${process.pid}`
const { analyzeImage, scanTextForAiTools, computeVerdict } = await import('../lib/analyze.js')
const { matchGeneratorFingerprints } = await import('../lib/fingerprints.js')
const { magnitudeSpectrum, radialProfile, decayExponent } = await import('../lib/spectrum.js')
const { describeJpegTables, parseDqtSegments } = await import('../lib/prnu.js')
const { readClaims, findC2paBoxes, readProvenance } = await import('../lib/c2pa.js')
const { readClassifier } = await import('../lib/providers.js')
const { combineModelScores, plattFit, calibrateScore } = await import('../lib/fusion.js')
const { packReport, openReport } = await import('../lib/reportLink.js')
const { analyzeTextPassage } = await import('../lib/textAnalyze.js')
const { fetchImageFromUrl, isInternal } = await import('../lib/fetchImage.js')
const { parseCsv, toCsv } = await import('../lib/bulk.js')
const { decodeGifFrames } = await import('../lib/gifDetect.js')
const { explainSignal } = await import('../lib/signals.js')

const grayOf = async image => {
  const { data } = await image.extract({ left: 0, top: 0, width: 256, height: 256 }).greyscale().raw().toBuffer({ resolveWithObject: true })
  return Float32Array.from({ length: 65536 }, (_, i) => data[i * (data.length / 65536)] / 255)
}

test('the spectrum has a wave where it belongs, on both sides', () => {
  const S = 64
  const magnitude = magnitudeSpectrum(Float32Array.from({ length: S * S }, (_, i) => Math.sin(2 * Math.PI * 5 * (i % S) / S)), S)
  const strongest = [...magnitude.keys()].sort((a, b) => magnitude[b] - magnitude[a]).slice(0, 2).sort((a, b) => a - b)
  assert.deepEqual(strongest, [5, 59]) // across is 5 and -5, down is 0
})

test('the decay of white noise is flat, that of a photo is not', async () => {
  const noise = Float32Array.from({ length: 65536 }, Math.random)
  assert.ok(Math.abs(decayExponent(radialProfile(noise, 256))) < 0.2)
  const beta = decayExponent(radialProfile(await grayOf(photo()), 256))
  assert.ok(beta > 0.5 && beta < 2.1, `β = ${beta}`)
})

test('a regular grid is found, and a photo has none', async () => {
  assert.deepEqual(matchGeneratorFingerprints(await grayOf(photo())).matches, [])
  for (const period of [4, 8, 16, 32]) {
    const grid = photo({ extra: (x, y) => (x % period === 0 ? 9 : 0) + (y % period === 0 ? 9 : 0) })
    const found = matchGeneratorFingerprints(await grayOf(grid)).matches.map(match => match.periodPx)
    assert.ok(found.includes(period), `${period} px: found ${found}`)
  }
})

test('the 8 px blocks of a JPEG are not taken for a generator', async () => {
  const jpeg = await photo().jpeg({ quality: 40 }).toBuffer()
  const result = await analyzeImage(jpeg)
  assert.equal(result.layers.fingerprints.matches.length, 0)
})

test('JPEG tables', async () => {
  const quality = async options => describeJpegTables(parseDqtSegments(await photo().jpeg(options).toBuffer()))
  assert.deepEqual(await quality({ quality: 82 }), { quality: 82 })
  assert.deepEqual(await quality({ quality: 35 }), { quality: 35 })
  assert.deepEqual(await quality({ quality: 80, quantisationTable: 3 }), { custom: true })
})

test('every shape and format goes through all the checks', async () => {
  const variants = {
    wide: photo({ width: 900, height: 300 }).jpeg(), tall: photo({ width: 300, height: 700 }).png(), tiny: photo({ width: 40, height: 60 }).png(),
    webp: photo().webp(), avif: photo({ width: 300, height: 300 }).avif(), grey: photo().greyscale().png(), transparent: photo().ensureAlpha(0.4).png(),
    tiff: photo().tiff(), sideways: photo().withMetadata({ orientation: 6 }).jpeg(),
  }
  for (const [name, image] of Object.entries(variants)) {
    const result = await analyzeImage(await image.toBuffer())
    for (const layer of ['metadata', 'dimensions', 'pixels', 'noise', 'anatomy']) {
      assert.ok(result.layers[layer]?.signals.length, `${name}: ${layer}`)
    }
    assert.ok(result.layers.pixels.measurements, name)
    assert.equal(result.saliency.cells.length, 64, name)
    assert.notEqual(result.verdict.level, 'likely-ai', name)
  }
})

test('a file that is not an image is refused', async () => {
  await assert.rejects(analyzeImage(Buffer.from('<svg>not really an image'.repeat(20))), /could not be read as an image/)
})

test('an image that says it was made by AI settles it', async () => {
  const png = await photo().png().toBuffer()
  const files = {
    'Stable Diffusion': withPngText(png, 'parameters', 'a castle at night\nSteps: 28, Sampler: Euler a, CFG scale: 7, Seed: 1, Size: 512x512'),
    ComfyUI: withPngText(png, 'prompt', '{"3": {"class_type": "KSampler"}}'),
    Midjourney: withPngText(png, 'Description', 'a castle --v 6 Job ID: 1, made with Midjourney'),
    'an AI model': await photo().withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/></rdf:RDF></x:xmpmeta>').jpeg().toBuffer(),
    'Adobe Firefly': await photo().withExif({ IFD0: { Software: 'Adobe Firefly 3' } }).jpeg().toBuffer(),
  }
  for (const [tool, file] of Object.entries(files)) {
    const result = await analyzeImage(file)
    assert.equal(result.layers.metadata.aiTool, tool)
    assert.equal(result.verdict.level, 'definitive-ai', tool)
    assert.ok(result.score >= 90 && result.band.lo >= 90, tool)
  }
})

test('a camera photo without models counts as likely real, one without metadata stays open', async () => {
  const camera = await photo({ width: 1203, height: 801 }).withExif({
    IFD0: { Make: 'Canon', Model: 'EOS R6' }, IFD2: { DateTimeOriginal: '2026:05:01 10:00:00', LensModel: 'RF 50mm', FNumber: '18/10' },
  }).jpeg().toBuffer()
  const result = await analyzeImage(camera)
  assert.equal(result.verdict.level, 'likely-real')
  assert.equal(result.layers.metadata.camera, 'Canon EOS R6')
  assert.equal((await analyzeImage(await photo().png().toBuffer())).verdict.level, 'inconclusive')
})

test('ordinary words are not taken for AI tools', () => {
  for (const text of ['Taiwan holiday', 'Adobe Photoshop 25.0', 'Partly cloudy', 'Sorana Popescu', 'Leonardo da Vinci', 'GIMP 2.10']) {
    assert.equal(scanTextForAiTools(text), null, text)
  }
  assert.equal(scanTextForAiTools('DALL-E 3'), 'DALL·E')
})

test('the verdict without models never claims that a picture is real', () => {
  const band = { lo: 10, hi: 60 }
  assert.equal(computeVerdict(30, band, true, false).level, 'inconclusive')
  assert.equal(computeVerdict(70, band, true, false).level, 'uncertain')
})

test('answers of classifiers', () => {
  assert.equal(readClassifier([{ label: 'hum', score: 0.9 }, { label: 'ai', score: 0.1 }]).aiScore, 10)
  assert.equal(readClassifier([[{ label: 'Human', score: 0.25 }, { label: 'AI', score: 0.75 }]]).aiScore, 75)
  assert.equal(readClassifier([{ label: 'real', score: 0.2 }]).aiScore, 80)
  assert.equal(readClassifier({ output: [0.4] }).aiScore, 40)
  assert.equal(readClassifier(1).aiScore, 100)
  assert.throws(() => readClassifier([{ label: 'painting', score: 0.9 }]), /no known label/)
  assert.throws(() => readClassifier({ hello: 1 }))
})

test('one model that is far off does not decide alone', () => {
  const { combined } = combineModelScores([{ aiScore: 92, weight: 0.45 }, { aiScore: 95, weight: 0.35 }, { aiScore: 3, weight: 0.2 }])
  assert.ok(combined > 80, `${combined}`)
})

test('scores are matched to what people report', () => {
  const samples = Array.from({ length: 200 }, (_, i) => ({ score: i / 2, judgement: i / 2 > 70 ? 'wrong_ai' : 'wrong_real' }))
  const curve = plattFit(samples)
  assert.ok(calibrateScore(60, curve).prob < 0.4)
  assert.ok(calibrateScore(90, curve).prob > 0.8)
  assert.equal(plattFit(samples.slice(0, 20)), null)
})

const cbor = text => Buffer.concat([text.length < 24 ? Buffer.from([0x60 + text.length]) : Buffer.from([0x78, text.length]), Buffer.from(text)])

test('Content Credentials', async () => {
  const claim = Buffer.concat([
    Buffer.from('\0\0\0\x20jumbjumdc2pa'), cbor('claim_generator'), cbor('OpenAI-API c2pa-rs/0.31'), cbor('dc:title'), cbor('image.png'),
    cbor('action'), cbor('c2pa.created'), cbor('softwareAgent'), Buffer.from([0xa1]), cbor('name'), cbor('GPT-image'),
    cbor('digitalSourceType'), cbor('http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia'),
  ])
  assert.deepEqual(readClaims(claim), {
    generator: 'OpenAI-API c2pa-rs/0.31', title: 'image.png', format: null, actions: ['c2pa.created'], agents: ['GPT-image'], sources: ['trainedAlgorithmicMedia'],
  })
  const jpeg = await photo().jpeg().toBuffer()
  const segment = Buffer.alloc(4)
  segment.writeUInt16BE(0xffeb, 0); segment.writeUInt16BE(claim.length + 2, 2)
  const file = Buffer.concat([jpeg.subarray(0, 2), segment, claim, jpeg.subarray(2)])
  assert.equal(findC2paBoxes(file)[0].container, 'jpeg')
  const result = await readProvenance(file)
  assert.equal(result.c2pa.generator, 'OpenAI-API c2pa-rs/0.31')
  assert.equal(result.aiToolSignals.length, 2)
  assert.equal((await analyzeImage(file)).verdict.level, 'definitive-ai')
})

test('camera data in the provenance report', async () => {
  const file = await photo().withExif({ IFD0: { Make: 'Nikon', Model: 'Z6', Software: 'Capture One' } }).jpeg().toBuffer()
  const { exif, chain, aiToolSignals, c2pa } = await readProvenance(file)
  assert.deepEqual([exif.make, exif.model, exif.software], ['Nikon', 'Z6', 'Capture One'])
  assert.deepEqual(chain.map(step => step.by), ['Nikon Z6', 'Capture One'])
  assert.deepEqual([aiToolSignals, c2pa.present], [[], false])
})

test('a shared link carries the report, for seven days', async () => {
  const result = await analyzeImage(await photo({ seed: 5 }).jpeg().toBuffer())
  const id = packReport(result)
  assert.ok(id.length < 7000 && /^[\w-]+$/.test(id), `${id.length}`)
  const report = openReport(id)
  assert.equal(report.score, result.score)
  assert.deepEqual(report.verdict.level, result.verdict.level)
  assert.ok(report.layers.pixels.signals[0].why)
  assert.equal(report.saliency.cells.length, 64)
  assert.equal(openReport(id, Date.now() + 8 * 86_400_000), null)
  assert.equal(openReport(id.slice(0, -9)), null)
  assert.equal(openReport('nonsense'), null)
})

test('a shared link takes only known fields', () => {
  const id = packReport({ score: 50, verdict: { level: 'x'.repeat(500), line1: 'y'.repeat(500), color: 'red;background:url(//x)' }, secret: 'z', layers: { models: null, a: { signals: 'no' } } })
  const report = openReport(id)
  assert.equal(report.verdict.color, undefined)
  assert.ok(report.verdict.line1.length <= 100)
  assert.equal(report.secret, undefined)
})

const human = `I missed the bus again. Second time this week! So I walked, which took most of an hour, and by the time I got to the market the good tomatoes were gone and Farid was already folding up his table. He laughed at me. "You need a watch," he said, or a bicycle, or a brother who drives. I bought onions. They were cheap and a bit soft, but my mother never complains about onions, only about being late, which I was.`

test('text: reads the writing, not the topic', async () => {
  const plain = await analyzeTextPassage(human)
  const about = await analyzeTextPassage(human + ' Later I asked ChatGPT and Claude about onions, and OpenAI has nothing to say about Farid.')
  assert.ok(plain.score < 50 && about.score < 55, `${plain.score} ${about.score}`)
  const confession = await analyzeTextPassage(`As an AI language model, I do not have personal experiences. ${human}`)
  assert.equal(confession.verdict.level, 'definitive-ai')
  assert.ok(plain.id)
})

test('internal addresses', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0']) assert.ok(isInternal(address), address)
  for (const address of ['8.8.8.8', '2606:4700::1111', '172.32.0.1']) assert.ok(!isInternal(address), address)
  for (const link of ['http://127.0.0.1/a.png', 'http://[::1]/a.png', 'http://2130706433/a.png', 'http://localhost/a.png', 'http://0x7f.1/', 'file:///etc/passwd', 'nonsense']) {
    const result = await fetchImageFromUrl(link)
    assert.equal(result.status, 400, `${link}: ${result.error}`)
  }
})

test('lists of links in and out', () => {
  assert.deepEqual(parseCsv('url,note\nhttps://a.com/1.png,x\n"https://a.com/2.png",y\nnot a link\n\nhttps://a.com/3.png\r\n'), ['https://a.com/1.png', 'https://a.com/2.png', 'https://a.com/3.png'])
  assert.match(toCsv([{ url: '=cmd()', error: 'say "hi"' }]), /"'=cmd\(\)".*"say ""hi"""/)
})

test('GIF frames are put together the way a browser does it', async () => {
  // A red picture, then a small green square that is cleared again, then a small blue one.
  const pkg = (await import('gifwrap')).default
  const frame = (w, h, color, options) => {
    const image = new pkg.BitmapImage(w, h, color)
    return new pkg.GifFrame(image, { delayCentisecs: 10, ...options })
  }
  const gif = await new pkg.GifCodec().encodeGif([
    frame(64, 64, 0xff0000ff, { disposalMethod: 1 }), frame(16, 16, 0x00ff00ff, { xOffset: 0, yOffset: 0, disposalMethod: 3 }), frame(16, 16, 0x0000ffff, { xOffset: 40, yOffset: 40, disposalMethod: 1 }),
  ], { loops: 0 })
  const { frames } = await decodeGifFrames(gif.buffer)
  const at = (n, x, y) => [...frames[n].rgba.slice((y * 64 + x) * 4, (y * 64 + x) * 4 + 3)]
  assert.deepEqual([at(0, 5, 5), at(1, 5, 5), at(2, 5, 5), at(2, 45, 45)], [[255, 0, 0], [0, 255, 0], [255, 0, 0], [0, 0, 255]])
})

test('every finding has an explanation of its own', async () => {
  const unknown = explainSignal('something that does not exist')
  const result = await analyzeImage(await photo({ seed: 9 }).jpeg().toBuffer())
  for (const layer of ['metadata', 'pixels', 'noise', 'fingerprints']) {
    for (const signal of result.layers[layer].signals) assert.notEqual(signal.why, unknown, signal.label)
  }
})

test('the example settings name every variable the code reads', () => {
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  for (const name of ['HUGGINGFACE_API_KEY', 'REPLICATE_MODEL', 'FAL_MODEL', 'TEXT_MODEL', 'FFMPEG_PATH', 'BULK_MAX_ROWS']) assert.match(example, new RegExp(`^${name}=`, 'm'))
})
