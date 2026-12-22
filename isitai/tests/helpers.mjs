// Pictures, clips and sounds made for the tests, a stand-in for the AI models, and the site itself.
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync, crc32 } from 'node:zlib'
import ffmpeg from 'ffmpeg-static'
import sharp from 'sharp'

/** Soft shapes with grain on top, close to a photo. `extra` can change the brightness of a pixel. */
export function photo({ width = 700, height = 460, grain = 14, extra = () => 0, seed = 1 } = {}) {
  let state = seed
  const random = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
  const waves = Array.from({ length: 40 }, (_, i) => ({ f: 1.17 ** i, a: random() * 6.3, p: random() * 6.3 }))
  const data = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let v = 0
    for (const { f, a, p } of waves) v += Math.sin((x * Math.cos(a) + y * Math.sin(a)) * f * 0.006 + p) / (f ** 0.9)
    v = 120 + v * 28 + (random() + random() - 1) * grain + extra(x, y)
    for (let c = 0; c < 3; c++) data[(y * width + x) * 3 + c] = Math.max(0, Math.min(255, v + c * 9 - 9))
  }
  return sharp(data, { raw: { width, height, channels: 3 } })
}

/** Puts a text chunk into a PNG, as image generators do. */
export function withPngText(png, name, text) {
  const body = Buffer.concat([Buffer.from('tEXt'), Buffer.from(`${name}\0${text}`, 'latin1')])
  const chunk = Buffer.alloc(body.length + 8)
  chunk.writeUInt32BE(body.length - 4, 0)
  body.copy(chunk, 4)
  chunk.writeUInt32BE(crc32(body), body.length + 4)
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)])
}

export const packed = text => deflateSync(text)

/** A clip or sound made by ffmpeg from its own test sources. */
export function media(args, name) {
  const folder = mkdtempSync(join(tmpdir(), 'isitai-test-'))
  try {
    const file = join(folder, name)
    execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args, file])
    return execFileSync(process.execPath, ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1]))', file], { maxBuffer: 1e8 })
  } finally { rmSync(folder, { recursive: true }) }
}

/** Answers like Hugging Face, Replicate, fal.ai and the worker, and serves pictures for links. */
export async function startStandIn(files = {}) {
  const standIn = { asked: [], image: 90, text: 88, audio: 80, broken: new Set() }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      const body = Buffer.concat(chunks)
      if (req.method === 'GET') {
        const file = files[req.url]
        if (!file) { res.writeHead(404); return res.end() }
        if (file.redirect) { res.writeHead(302, { location: file.redirect }); return res.end() }
        res.writeHead(200, { 'content-type': file.type }); return res.end(file.body)
      }
      standIn.asked.push({ url: req.url, authorization: req.headers.authorization, type: req.headers['content-type'], size: body.length, body })
      if ([...standIn.broken].some(name => req.url.includes(name))) return json({ error: 'overloaded' }, 503)
      const share = standIn.image / 100
      if (req.url.includes('text-detection')) return json([[{ label: 'AI', score: standIn.text / 100 }, { label: 'Human', score: 1 - standIn.text / 100 }]])
      if (req.url.includes('/models/umm-maybe')) return json([{ label: 'human', score: 1 - share }, { label: 'artificial', score: share }])
      if (req.url.includes('/models/haywoodsloan')) return json([{ label: 'artificial', score: share }, { label: 'real', score: 1 - share }])
      if (req.url.includes('/models/Ateeqq')) return json([{ label: 'ai', score: share }, { label: 'hum', score: 1 - share }])
      if (req.url === '/replicate') return json({ status: 'succeeded', output: { ai_probability: share } })
      if (req.url.startsWith('/fal/')) return json({ results: [{ label: 'real', score: 1 - share }] })
      if (req.url === '/classify') return json({ aiScore: standIn.image, model: 'test/worker' })
      if (req.url === '/audio-classify') return json({ aiScore: standIn.audio, model: 'test/audio' })
      json({ error: 'unknown' }, 404)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  standIn.url = `http://127.0.0.1:${server.address().port}`
  standIn.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
  return standIn
}

/** Starts the built site with the given settings. */
export async function startSite(env = {}) {
  const data = mkdtempSync(join(tmpdir(), 'isitai-data-'))
  const port = 20000 + Math.floor(Math.random() * 20000)
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/HUGGING|REPLICATE|FAL_|MODEL_|CRON_|ISITAI_/.test(name)))
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(port), '-H', '127.0.0.1'], {
    env: { ...clean, DATA_DIR: data, RATE_LIMIT_DISABLED: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk })
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${url}/api/detect`)).ok) break } catch { /* not up yet */ }
    if (i > 100 || child.exitCode !== null) throw new Error(`the site did not start:\n${log}`)
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return {
    url, log: () => log,
    async send(path, fields) {
      const form = new FormData()
      for (const [name, value] of Object.entries(fields)) form.append(name, new Blob([value.body], { type: value.type }), value.name || 'file')
      return answer(await fetch(url + path, { method: 'POST', body: form }))
    },
    async post(path, body, headers = {}) {
      return answer(await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }))
    },
    async get(path, headers) { return answer(await fetch(url + path, { headers })) },
    async stop() {
      child.kill()
      await new Promise(resolve => { if (child.exitCode !== null || child.signalCode) resolve(); else child.on('exit', resolve) })
      rmSync(data, { recursive: true, force: true })
    },
  }
}

async function answer(response) {
  const text = await response.text()
  let body = text
  try { body = JSON.parse(text) } catch { /* not JSON */ }
  return { status: response.status, body, headers: response.headers }
}
