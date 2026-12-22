import { analyzeImage, MAX_BYTES } from '../../../lib/analyze'
import { rateLimit, getClientIp, rateLimitResponse } from '../../../lib/rateLimit'
import { getCached } from '../../../lib/cache'
import { fetchImageFromUrl } from '../../../lib/fetchImage'
import { record } from '../../../lib/metrics'

export const runtime = 'nodejs'
export const maxDuration = 60

// POST /api/detect  — multipart form with `image` file OR JSON body { url }
export async function POST(request) {
  const started = Date.now()
  try {
    // ── API key auth (optional): raises limits when ISITAI_API_KEY is configured ──
    const serverKey = process.env.ISITAI_API_KEY
    const authHeader = request.headers.get('authorization') || ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null
    const authenticated = !!(serverKey && bearer && bearer === serverKey)

    // ── per-IP rate limit ──
    const ip = getClientIp(request)
    const limit = authenticated
      ? Number(process.env.RATE_LIMIT_AUTH || 60)
      : Number(process.env.RATE_LIMIT_DETECT || 12)
    const rl = rateLimit(`detect:${authenticated ? 'key' : ip}`, limit, 60_000)
    if (!rl.ok) return rateLimitResponse(rl.retryAfterSec)

    const contentType = request.headers.get('content-type') || ''
    let buffer = null
    let mimeType = 'image/jpeg'
    let source = 'upload'

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData()
      const image = formData.get('image')
      if (!image || typeof image === 'string') {
        return Response.json({ error: 'No image provided' }, { status: 400 })
      }
      if (!image.type || !image.type.startsWith('image/')) {
        return Response.json({ error: 'File is not an image' }, { status: 415 })
      }
      if (image.size > MAX_BYTES) {
        return Response.json({ error: `Image too large — limit is ${MAX_BYTES / 1024 / 1024} MB` }, { status: 413 })
      }
      mimeType = image.type
      buffer = Buffer.from(await image.arrayBuffer())
    } else if (contentType.includes('application/json')) {
      // URL mode: server fetches the image (bypasses browser CORS on images)
      const body = await request.json().catch(() => ({}))
      const url = body.url
      if (!url || typeof url !== 'string') {
        return Response.json({ error: 'Provide an image "url" or upload a file' }, { status: 400 })
      }
      const fetched = await fetchImageFromUrl(url)
      if (fetched.error) return Response.json({ error: fetched.error }, { status: fetched.status })
      buffer = fetched.buffer
      mimeType = fetched.mimeType
      source = 'url'
    } else {
      return Response.json({ error: 'Send multipart form (image) or JSON { url }' }, { status: 415 })
    }

    const result = await analyzeImage(buffer, mimeType)
    record('detect', Date.now() - started, true)
    return Response.json({ ...result, source, rateRemaining: rl.remaining })
  } catch (error) {
    record('detect', Date.now() - started, false)
    return Response.json({ error: String(error?.message || error).slice(0, 200) }, { status: error?.status || 500 })
  }
}

// GET /api/detect?id=… — fetch a cached result by id (results only, never images)
// Without ?id: public API documentation + live status
export async function GET(request) {
  const { searchParams } = new URL(request.url)
  const id = searchParams.get('id')
  if (id) {
    const hit = getCached(id)
    if (!hit) return Response.json({ error: 'No cached result for that id. Results are kept for 10 minutes.' }, { status: 404 })
    return Response.json({ ...hit, cached: true })
  }
  return Response.json({
    name: 'IsItAI Detection API',
    version: 1,
    usage: {
      endpoint: 'POST /api/detect',
      upload: 'multipart/form-data with field "image"',
      urlMode: 'application/json with { "url": "https://…/image.jpg" }',
      apiKeyHeader: 'Authorization: Bearer $ISITAI_API_KEY (optional — enables higher limits)',
      response: '{ score, band, verdict, layers: { models, metadata, dimensions, structure, pixels } }',
    },
    examples: {
      curlUpload: 'curl -F "image=@photo.jpg" https://isitai-gilt.vercel.app/api/detect',
      curlUrl: 'curl -X POST -H "Content-Type: application/json" -d \'{"url":"https://example.com/a.jpg"}\' https://isitai-gilt.vercel.app/api/detect',
    },
    limits: { anonymous: '12/min per IP', authenticated: '60/min per key', maxBytes: MAX_BYTES },
    privacy: 'Images are analyzed transiently and never stored.',
  })
}
