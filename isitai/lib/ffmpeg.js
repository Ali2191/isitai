// Reads audio and video with ffmpeg. The npm package ffmpeg-static brings a copy, so it also works on hosts
// that have none. FFMPEG_PATH points to another one.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import bundled from 'ffmpeg-static'

const MAX_SECONDS = 40
const candidates = () => [process.env.FFMPEG_PATH, bundled, join(/* turbopackIgnore: true */ process.cwd(), 'node_modules/ffmpeg-static/ffmpeg')]
const program = () => candidates().find(path => path && existsSync(/* turbopackIgnore: true */ path)) || 'ffmpeg'

/** Runs ffmpeg and gives back what it writes to standard output, and its messages. */
function run(args) {
  return new Promise((resolve, reject) => {
    // Only files, never the network: a playlist inside an upload must not make us download something.
    const child = spawn(/* turbopackIgnore: true */ program(), ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file,pipe', ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill('SIGKILL'), MAX_SECONDS * 1000)
    const chunks = []
    let messages = ''
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.on('data', chunk => { messages = (messages + chunk).slice(-8000) })
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, output: Buffer.concat(chunks), messages }) })
  })
}

async function withFile(buffer, work) {
  const folder = await mkdtemp(join(tmpdir(), 'isitai-'))
  try {
    const file = join(folder, 'input')
    await writeFile(file, buffer)
    return await work(file)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

let available = null
export const hasFfmpeg = () => (available ||= run(['-version']).then(({ code }) => code === 0, () => false))

function secondsIn(messages) {
  const [, h, m, s] = /Duration: (\d+):(\d+):([\d.]+)/.exec(messages) || []
  return h === undefined ? null : h * 3600 + m * 60 + Number(s)
}

/** Up to `count` frames spread over the whole clip, as JPEG files. */
export async function videoFrames(buffer, count) {
  return withFile(buffer, async file => {
    const { messages } = await run(['-i', file])
    const seconds = secondsIn(messages)
    const rate = seconds > 0 ? count / seconds : 1
    const { code, output, messages: problems } = await run(['-loglevel', 'error', '-i', file, '-an', '-vf', `fps=${rate.toFixed(5)}`, '-frames:v', String(count), '-q:v', '2', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'])
    const frames = splitJpegs(output)
    if (!frames.length) throw new Error(code === null ? 'the clip takes too long to read' : (problems.split('\n').find(Boolean) || 'no video in this file').replaceAll(file, 'the file').slice(0, 140))
    return { frames, seconds }
  })
}

function splitJpegs(data) {
  const frames = []
  for (let start = data.indexOf('\xff\xd8\xff', 0, 'latin1'); start !== -1;) {
    const next = data.indexOf('\xff\xd9\xff\xd8\xff', start, 'latin1')
    frames.push(data.subarray(start, next === -1 ? data.length : next + 2))
    start = next === -1 ? -1 : next + 2
  }
  return frames
}

/** The sound of a file as 16 kHz mono samples. */
export async function audioSamples(buffer) {
  return withFile(buffer, async file => {
    const { output, messages } = await run(['-loglevel', 'error', '-i', file, '-vn', '-t', '600', '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1'])
    if (output.length < 3200) throw new Error((messages.split('\n').find(Boolean) || 'no sound in this file').replaceAll(file, 'the file').slice(0, 140))
    const samples = new Int16Array(output.length >> 1)
    for (let i = 0; i < samples.length; i++) samples[i] = output.readInt16LE(i * 2)
    return samples
  })
}
