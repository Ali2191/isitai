import { analyzeImage, MAX_BYTES } from '../../../lib/analyze'
import { packReport, REPORT_DAYS } from '../../../lib/reportLink'
import { fetchImageFromUrl } from '../../../lib/fetchImage'
import { rateLimit, getClientIp, rateLimitResponse } from '../../../lib/rateLimit'

export const runtime = 'nodejs'
export const maxDuration = 60

// POST /api/report — create a shareable report.
// Accepts multipart `image` file OR JSON { url }.
// Returns { id, url } for /r/[id]. The id holds the result itself, without the image, so nothing is stored.

export async function POST(request) {
  try {
    const ip = getClientIp(request)
    const rl = rateLimit(`report:${ip}`, Number(process.env.RATE_LIMIT_REPORT || 10), 60_000)
    if (!rl.ok) return rateLimitResponse(rl.retryAfterSec)

    const contentType = request.headers.get('content-type') || ''
    let buffer = null
    let mimeType = 'image/jpeg'

    if (contentType.includes('multipart/form-data')) {
      const formData = await request.formData()
      const image = formData.get('image')
      if (!image || typeof image === 'string') {
        return Response.json({ error: 'No image provided' }, { status: 400 })
      }
      if (image.size > MAX_BYTES) {
        return Response.json({ error: `Image too large — limit is ${MAX_BYTES / 1024 / 1024} MB` }, { status: 413 })
      }
      mimeType = image.type || 'image/jpeg'
      buffer = Buffer.from(await image.arrayBuffer())
    } else if (contentType.includes('application/json')) {
      const body = await request.json().catch(() => ({}))
      // Client can share an already-computed result (from /api/detect) instead
      // of re-uploading the image — avoids double analysis and double HF calls.
      if (body.result && typeof body.result === 'object' && typeof body.result.score === 'number') {
        return reportFor(body.result, request)
      }
      const url = body.url
      if (!url || typeof url !== 'string') return Response.json({ error: 'Provide "url" or upload an image' }, { status: 400 })
      const fetched = await fetchImageFromUrl(url)
      if (fetched.error) return Response.json({ error: fetched.error }, { status: fetched.status })
      buffer = fetched.buffer
      mimeType = fetched.mimeType
    } else {
      return Response.json({ error: 'Send multipart form (image) or JSON { url }' }, { status: 415 })
    }

    return reportFor(await analyzeImage(buffer, mimeType), request)
  } catch (error) {
    return Response.json({ error: String(error?.message || error).slice(0, 200) }, { status: error?.status || 500 })
  }
}

function reportFor(result, request) {
  const id = packReport(result)
  const base = process.env.NEXT_PUBLIC_SITE_URL || addressOf(request)
  return Response.json({ id, url: `${base}/r/${id}`, expiresInSeconds: REPORT_DAYS * 86_400, score: result.score, verdict: result.verdict })
}

/** The address the visitor used, also behind a proxy. */
function addressOf(request) {
  const url = new URL(request.url)
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host
  return `${request.headers.get('x-forwarded-proto')?.split(',')[0] || url.protocol.slice(0, -1)}://${host}`
}
