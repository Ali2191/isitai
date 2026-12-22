import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { media, photo, startSite, startStandIn, withPngText } from './helpers.mjs'

let standIn, site, plain, jpeg

before(async () => {
  jpeg = await photo().jpeg().toBuffer()
  standIn = await startStandIn({
    '/photo.jpg': { type: 'image/jpeg', body: jpeg }, '/page': { type: 'text/html', body: '<p>hello</p>'.repeat(9) },
    '/moved': { redirect: '/photo.jpg' }, '/loop': { redirect: '/loop' }, '/huge.jpg': { type: 'image/jpeg', body: Buffer.alloc(11 * 1024 * 1024) },
  })
  site = await startSite({ HUGGINGFACE_API_KEY: 'test-hf', HUGGINGFACE_URL: standIn.url, ALLOW_INTERNAL_URLS: '1', BREAKER_FAILS: '1000', ISITAI_API_KEY: 'key' })
  plain = await startSite({ CRON_SECRET: 'cron' })
})
after(async () => { await site?.stop(); await plain?.stop(); await standIn?.close() })

const image = body => ({ image: { body, type: 'image/jpeg', name: 'a.jpg' } })

test('an image goes to three models, and their answer decides', async () => {
  standIn.image = 94
  const made = await site.send('/api/detect', image(await photo({ seed: 11 }).jpeg().toBuffer()))
  assert.equal(made.status, 200)
  assert.equal(made.body.layers.models.results.length, 3)
  assert.deepEqual([made.body.degraded, made.body.combined], [false, 94])
  assert.match(made.body.verdict.level, /-ai$/)
  assert.ok(standIn.asked.every(call => call.authorization === 'Bearer test-hf'))

  standIn.image = 3
  const real = await site.send('/api/detect', image(await photo({ seed: 12 }).jpeg().toBuffer()))
  assert.match(real.body.verdict.level, /-real$/)
})

test('the result carries on when a model is down', async () => {
  standIn.image = 92
  standIn.broken.add('haywoodsloan')
  const { body } = await site.send('/api/detect', image(await photo({ seed: 13 }).jpeg().toBuffer()))
  standIn.broken.clear()
  assert.equal(body.layers.models.results.length, 2)
  assert.equal(body.degraded, true)
  assert.match(body.degradedReason, /1 of the AI models did not answer/)
  assert.match(body.verdict.level, /-ai$/)
})

test('without models only the file and its pixels are checked', async () => {
  const { body } = await plain.send('/api/detect', image(jpeg))
  assert.equal(body.verdict.level, 'inconclusive')
  assert.equal(body.layers.models.available, false)
  const png = withPngText(await photo().png().toBuffer(), 'parameters', 'a cat\nSteps: 20, Sampler: Euler, Seed: 1')
  assert.equal((await plain.send('/api/detect', { image: { body: png, type: 'image/png' } })).body.verdict.level, 'definitive-ai')
})

test('Replicate, fal.ai and a worker', async () => {
  standIn.image = 88
  const other = await startSite({
    REPLICATE_API_TOKEN: 'r', REPLICATE_MODEL: 'someone/detector:1', REPLICATE_URL: `${standIn.url}/replicate`,
    FAL_KEY: 'a:b', FAL_MODEL: 'someone/detector', FAL_URL: `${standIn.url}/fal`, MODEL_WORKER_URL: standIn.url, MODEL_WORKER_TOKEN: 'w',
  })
  try {
    const { body } = await other.send('/api/detect', image(jpeg))
    assert.deepEqual(body.layers.models.results.map(model => [model.provider, model.aiScore]), [['worker', 88], ['replicate', 88], ['fal', 88]])
    assert.equal(standIn.asked.find(call => call.url === '/classify').authorization, 'Bearer w')
    const sound = media(['-f', 'lavfi', '-i', 'sine=frequency=300:duration=2'], 'a.wav')
    const audio = await other.send('/api/audio', { audio: { body: sound, type: 'audio/wav' } })
    assert.equal(audio.body.layers.models.combined, 80)
    assert.equal(standIn.asked.find(call => call.url === '/audio-classify').size, 2 * 16000 * 4)
  } finally { await other.stop() }
})

test('links', async () => {
  const at = path => site.post('/api/detect', { url: standIn.url + path })
  assert.equal((await at('/photo.jpg')).body.source, 'url')
  assert.equal((await at('/moved')).status, 200)
  assert.deepEqual([(await at('/loop')).status, (await at('/page')).status, (await at('/nothing')).status, (await at('/huge.jpg')).status], [422, 415, 422, 413])
  assert.match((await plain.post('/api/detect', { url: standIn.url + '/photo.jpg' })).body.error, /Internal addresses/)
  assert.match((await plain.post('/api/report', { url: 'http://localhost/a.png' })).body.error, /Internal addresses/)
  assert.match((await plain.post('/api/video', { url: 'http://169.254.169.254/latest' })).body.error, /Internal addresses/)
})

test('wrong requests get a clear answer', async () => {
  assert.equal((await plain.post('/api/detect', {})).status, 400)
  assert.equal((await plain.send('/api/detect', { image: { body: 'x'.repeat(500), type: 'image/png' } })).status, 415)
  assert.equal((await plain.send('/api/detect', { image: { body: 'x', type: 'text/plain' } })).status, 415)
  assert.equal((await plain.send('/api/detect', { image: { body: Buffer.alloc(11 * 1024 * 1024), type: 'image/png' } })).status, 413)
  assert.equal((await plain.send('/api/video', { video: { body: 'x'.repeat(500), type: 'video/mp4' } })).status, 415)
  assert.equal((await plain.send('/api/audio', { audio: { body: 'x'.repeat(500), type: 'audio/mpeg' } })).status, 415)
  assert.equal((await plain.post('/api/text', { text: 'too short' })).status, 400)
})

test('a result can be fetched again and shared', async () => {
  const { body } = await site.send('/api/detect', image(jpeg))
  assert.equal((await site.get(`/api/detect?id=${body.id}`)).body.score, body.score)
  const shared = await site.post('/api/report', { result: body })
  assert.equal(shared.body.url, `${site.url}/r/${shared.body.id}`)
  // The other server has never seen this result, and can show it all the same.
  const report = await plain.get(`/api/report/${shared.body.id}`)
  assert.equal(report.body.score, body.score)
  assert.equal((await plain.get(`/r/${shared.body.id}`)).status, 200)
  const print = await plain.get(`/api/report-pdf?id=${shared.body.id}`)
  assert.match(print.body, /haywoodsloan\/ai-image-detector-deploy → AI probability \d+%/)
  assert.equal((await plain.get('/api/report/nonsense')).status, 404)
  assert.equal((await plain.get('/api/report-pdf?id=nonsense')).status, 410)
  assert.equal((await site.send('/api/report', image(jpeg))).body.score, body.score)
})

test('the public page of a file lists its results', async () => {
  const picture = await photo({ seed: 21 }).jpeg().toBuffer()
  const { body } = await plain.send('/api/detect', image(picture))
  const page = await plain.get(`/i/${body.sha256}`)
  assert.match(page.body, /<td[^>]*>inconclusive<\/td>/)
})

test('text', async () => {
  const text = 'The market was loud and wet this morning. I bought onions from Farid, who still owes me for the radio. '.repeat(4)
  standIn.text = 97
  const { body } = await site.post('/api/text', { text })
  assert.deepEqual([body.layers.models.available, body.layers.models.combined], [true, 97])
  assert.match(body.verdict.level, /-ai$/)
  assert.ok(body.saliency.sentences.length > 4)
  const alone = await plain.post('/api/text', { text })
  assert.equal(alone.body.layers.models.available, false)
  assert.equal((await site.post('/api/report', { result: body })).status, 200)
})

test('video: the whole length is looked at, and frames go to the models', async () => {
  // Red for 10 seconds, then blue for 10.
  const clip = media(['-f', 'lavfi', '-i', 'color=red:s=320x240:d=10:r=10', '-f', 'lavfi', '-i', 'color=blue:s=320x240:d=10:r=10', '-filter_complex', '[0][1]concat,noise=alls=12:allf=t,format=yuv420p', '-c:v', 'libx264'], 'a.mp4')
  standIn.image = 90
  const made = await site.send('/api/video', { video: { body: clip, type: 'video/mp4' } })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  assert.equal(Math.round(made.body.seconds), 20)
  assert.equal(made.body.framesSampled, 12)
  const light = made.body.perFrame.map(frame => frame.brightness)
  assert.ok(Math.abs(light[0] - light.at(-1)) > 0.1, 'the last frame comes from the end of the clip')
  assert.equal(made.body.layers.models.results.length, 3)
  assert.equal(made.body.verdict.level, 'likely-ai')
  assert.equal((await plain.send('/api/video', { video: { body: clip, type: 'video/mp4' } })).body.verdict.level, 'uncertain')
})

test('animated GIFs', async () => {
  const gif = media(['-f', 'lavfi', '-i', 'testsrc=s=160x120:d=2:r=8'], 'a.gif')
  standIn.image = 5
  const video = await site.send('/api/video', { video: { body: gif, type: 'image/gif' } })
  assert.deepEqual([video.body.mode, video.body.layers.models.results.length], ['gif', 3])
  const still = await site.send('/api/detect', { image: { body: gif, type: 'image/gif' } })
  assert.deepEqual([still.body.animated, still.body.imageDimensions.width, still.body.layers.models.results.length], [true, 160, 3])
  assert.ok(still.body.score < 40)
})

test('audio in the usual formats', async () => {
  for (const name of ['a.wav', 'a.mp3', 'a.ogg', 'a.m4a', 'a.flac']) {
    const sound = media(['-f', 'lavfi', '-i', 'anoisesrc=d=3:c=pink:a=0.3'], name)
    const { status, body } = await plain.send('/api/audio', { audio: { body: sound, type: 'audio/mpeg', name }, reference: { body: sound, type: 'audio/mpeg', name } })
    assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`)
    assert.ok(Math.abs(body.stats.durationSec - 3) < 0.2, name)
    assert.equal(body.waveform.envelope.length, 240)
    assert.equal(body.layers.structure.signals.some(signal => signal.suspicious), false, name)
    assert.equal(body.voiceConsistency.distance, 0)
    assert.equal(body.verdict.level, 'uncertain')
    assert.equal(body.pcm, undefined)
  }
})

test('lists of links', async () => {
  const urls = [`${standIn.url}/photo.jpg`, `${standIn.url}/page`]
  const { body } = await site.post('/api/bulk', { urls: [...urls, 5, null] })
  assert.equal(body.count, 2)
  assert.ok(body.rows[0].score > 0)
  assert.match(body.rows[1].error, /did not return an image/)
  const csv = await site.post('/api/bulk?format=csv', `url\n${urls[0]}`, { 'content-type': 'text/csv' })
  assert.equal(csv.body.split('\n').length, 2)
  assert.equal((await site.post('/api/bulk', { urls: Array(80).fill(urls[1]) })).body.count, 50)
})

test('comparing two images', async () => {
  const changed = await photo({ extra: (x, y) => (x > 300 && x < 450 && y > 100 && y < 250 ? 90 : 0) }).jpeg().toBuffer()
  const send = other => plain.send('/api/compare', { original: { body: jpeg, type: 'image/jpeg' }, suspected: { body: other, type: 'image/jpeg' } })
  assert.equal((await send(jpeg)).body.verdict.level, 'likely-same')
  assert.ok((await send(changed)).body.changedTiles > 10)
  assert.equal((await send(Buffer.from('nonsense'.repeat(20)))).status, 415)
})

test('provenance', async () => {
  const file = await photo().withExif({ IFD0: { Make: 'Sony', Model: 'A7' } }).jpeg().toBuffer()
  const { body } = await plain.send('/api/provenance', { file: { body: file, type: 'image/jpeg', name: 'b.jpg' } })
  assert.deepEqual([body.exif.make, body.fileName], ['Sony', 'b.jpg'])
})

test('feedback is counted, and the weekly job needs its password', async () => {
  for (const judgement of ['correct', 'correct', 'wrong_ai']) assert.equal((await plain.post('/api/feedback', { score: 70, judgement })).status, 200)
  assert.equal((await plain.post('/api/feedback', { score: 'x', judgement: 'correct' })).status, 400)
  const { body } = await plain.get('/api/feedback')
  assert.deepEqual([body.total, body.agreementPct], [3, 66.7])
  for (const path of ['/api/calibrate', '/api/cron/calibrate']) {
    assert.equal((await plain.get(path)).status, 401)
    assert.equal((await plain.get(path, { authorization: 'Bearer cron' })).status, 200)
  }
})

test('status', async () => {
  const { body } = await site.get('/api/status')
  assert.equal(body.overall, 'operational')
  assert.deepEqual([body.components.models.length, body.components.ffmpeg.available], [3, true])
  assert.ok(body.metrics.endpoints.detect.count > 0)
  assert.equal((await plain.get('/api/status')).body.overall, 'degraded')
})

test('too many requests are stopped, a key allows more', async () => {
  const strict = await startSite({ RATE_LIMIT_DISABLED: '', RATE_LIMIT_DETECT: '2', ISITAI_API_KEY: 'key' })
  try {
    const statuses = []
    for (let i = 0; i < 3; i++) statuses.push((await strict.post('/api/detect', {})).status)
    assert.deepEqual(statuses, [400, 400, 429])
    assert.equal((await strict.post('/api/detect', {}, { authorization: 'Bearer key' })).status, 400)
  } finally { await strict.stop() }
})

test('every page opens', async () => {
  for (const path of ['/', '/isitext', '/isitaudio', '/isvideo', '/compare', '/provenance', '/bulk-audit', '/api-guide', '/privacy', '/terms', '/how-to-detect-ai-images', '/midjourney-vs-dalle-detector', '/ai-video-deepfake-guide', '/sitemap.xml', '/robots.txt']) {
    assert.equal((await plain.get(path)).status, 200, path)
  }
  assert.equal((await plain.get('/nothing-here')).status, 404)
})
