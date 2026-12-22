// Calls image and text classifiers that run elsewhere: on Hugging Face, Replicate or fal.ai.
// Every model has a circuit breaker: after 3 failures in a row it is left alone for a minute, so that one
// model that is down does not slow down every request.
//
//   HUGGINGFACE_API_KEY                    uses the built-in list of models
//   REPLICATE_API_TOKEN + REPLICATE_MODEL  adds a Replicate model (its version id)
//   FAL_KEY + FAL_MODEL                    adds a fal.ai model (its endpoint id)
//   MODEL_TIMEOUT_MS                       limit for each call (default 12 000)
import { shared } from './shared.js'

const FAIL_THRESHOLD = Number(process.env.BREAKER_FAILS || 3)
const OPEN_MS = Number(process.env.BREAKER_OPEN_MS || 60_000)

// ── circuit breaker ──────────────────────────────────────────────────────────
const breakers = shared('breakers', () => new Map()) // key -> { fails, openedAt }

export function breakerState(key) {
  const b = breakers.get(key)
  if (!b) return 'closed'
  if (b.openedAt && Date.now() - b.openedAt > OPEN_MS) return 'half-open'
  return b.openedAt ? 'open' : 'closed'
}

export function breakerAllows(key) {
  return breakerState(key) !== 'open'
}

export function breakerRecord(key, ok) {
  const b = breakers.get(key) || { fails: 0, openedAt: null }
  if (ok) {
    b.fails = 0
    b.openedAt = null
  } else {
    b.fails += 1
    if (b.fails >= FAIL_THRESHOLD) b.openedAt = Date.now()
  }
  breakers.set(key, b)
}

/** Snapshot for /api/status — how healthy is each provider right now? */
export function breakerSnapshot() {
  const out = {}
  for (const [k, b] of breakers) out[k] = { fails: b.fails, state: breakerState(k) }
  return out
}

// ── provider registry ────────────────────────────────────────────────────────
export function activeProviders() {
  const list = []
  if (process.env.HUGGINGFACE_API_KEY) list.push('huggingface')
  if (process.env.REPLICATE_API_TOKEN && process.env.REPLICATE_MODEL) list.push('replicate')
  if (process.env.FAL_KEY && process.env.FAL_MODEL) list.push('fal')
  return list
}

const AI_LABEL = /^(ai|ai[-_ ]?(generated|image|made)|artificial|fake|generated|deepfake|synthetic|machine|positive)$/i
const HUMAN_LABEL = /^(hum|human|real|authentic|natural|photo|not[-_ ]?ai|negative)$/i

/** Turns the answers that classifiers give into a number from 0 (made by a person) to 100 (made by AI). */
export function readClassifier(output) {
  let out = output
  while (Array.isArray(out) && Array.isArray(out[0])) out = out[0]
  if (Array.isArray(out) && typeof out[0] !== 'object') out = out[0]
  const percent = value => Math.round(Math.max(0, Math.min(100, value <= 1 ? value * 100 : value)))
  if (typeof out === 'number') return { aiScore: percent(out), rawLabels: [] }
  if (typeof out === 'string' && out.trim() !== '') {
    if (Number.isFinite(Number(out))) return readClassifier(Number(out))
    if (AI_LABEL.test(out.trim())) return { aiScore: 95, rawLabels: [] }
    if (HUMAN_LABEL.test(out.trim())) return { aiScore: 5, rawLabels: [] }
  }
  if (Array.isArray(out)) {
    const rawLabels = out.map(entry => ({ label: String(entry?.label), score: percent(Number(entry?.score) || 0) }))
    const ai = rawLabels.find(entry => AI_LABEL.test(entry.label))
    const human = rawLabels.find(entry => HUMAN_LABEL.test(entry.label))
    if (ai) return { aiScore: ai.score, rawLabels }
    if (human) return { aiScore: 100 - human.score, rawLabels }
    throw new Error(`no known label in ${rawLabels.map(entry => entry.label).join(', ').slice(0, 80)}`)
  }
  if (out && typeof out === 'object') {
    for (const key of ['aiScore', 'ai_score', 'ai_probability', 'probability', 'score']) {
      if (typeof out[key] === 'number') return { aiScore: percent(out[key]), rawLabels: [] }
    }
    for (const key of ['output', 'result', 'results', 'label']) if (out[key] != null) return readClassifier(out[key])
  }
  throw new Error('the model answered in a form that is not understood')
}

async function ask(url, options, timeoutMs) {
  const res = await fetch(url, { method: 'POST', ...options, signal: AbortSignal.timeout(timeoutMs) })
  const body = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 120)}`)
  try { return JSON.parse(body) } catch { throw new Error('the answer is not JSON') }
}

const HF = () => process.env.HUGGINGFACE_URL || 'https://router.huggingface.co/hf-inference'

async function hfClassify(model, body, contentType, timeoutMs) {
  return readClassifier(await ask(`${HF()}/models/${model}`, {
    headers: { Authorization: `Bearer ${process.env.HUGGINGFACE_API_KEY}`, 'Content-Type': contentType }, body,
  }, timeoutMs))
}

const dataUrl = (buffer, mimeType) => `data:${mimeType};base64,${buffer.toString('base64')}`

async function replicateClassify(model, buffer, mimeType, timeoutMs) {
  const answer = await ask(process.env.REPLICATE_URL || 'https://api.replicate.com/v1/predictions', {
    headers: { Authorization: `Bearer ${process.env.REPLICATE_API_TOKEN}`, 'Content-Type': 'application/json', Prefer: 'wait' },
    body: JSON.stringify({ version: model, input: { [process.env.REPLICATE_INPUT || 'image']: dataUrl(buffer, mimeType) } }),
  }, timeoutMs)
  if (answer.status !== 'succeeded') throw new Error(`Replicate: ${answer.error || answer.status}`)
  return readClassifier(answer.output)
}

async function falClassify(model, buffer, mimeType, timeoutMs) {
  return readClassifier(await ask(`${process.env.FAL_URL || 'https://fal.run'}/${model}`, {
    headers: { Authorization: `Key ${process.env.FAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ image_url: dataUrl(buffer, mimeType) }),
  }, timeoutMs))
}

/** Asks Hugging Face whether a text was written by AI. */
export async function classifyText(text, timeoutMs = Number(process.env.MODEL_TIMEOUT_MS || 12000)) {
  const model = process.env.TEXT_MODEL || 'fakespot-ai/roberta-base-ai-text-detection-v1'
  const key = `text:${model}`
  if (!breakerAllows(key)) throw new Error('the text model is paused after several failures')
  try {
    const { aiScore } = await hfClassify(model, JSON.stringify({ inputs: text, parameters: { truncation: true, top_k: 2 } }), 'application/json', timeoutMs)
    breakerRecord(key, true)
    return { name: model, shortName: model.split('/').pop(), aiScore }
  } catch (error) { breakerRecord(key, false); throw error }
}

const PROVIDERS = { huggingface: hfClassify, replicate: replicateClassify, fal: falClassify }

/** Asks one model about one image. Returns { aiScore, rawLabels, provider }. */
export async function callProvider(model, buffer, mimeType = 'image/jpeg', timeoutMs = Number(process.env.MODEL_TIMEOUT_MS || 12000)) {
  const key = `${model.provider}:${model.name}`
  if (!breakerAllows(key)) throw new Error(`${model.name}: paused after several failures`)
  try {
    const answer = await PROVIDERS[model.provider](model.name, buffer, mimeType, timeoutMs)
    breakerRecord(key, true)
    return { ...answer, provider: model.provider }
  } catch (error) {
    breakerRecord(key, false)
    throw new Error(`${model.name}: ${String(error?.message || error).slice(0, 140)}`)
  }
}
