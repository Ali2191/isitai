import { getCached } from '../../../lib/cache'
import { openReport } from '../../../lib/reportLink'
import { buildEvidenceHtml } from '../../../lib/evidencePack'
import { rateLimit, getClientIp, rateLimitResponse } from '../../../lib/rateLimit'

export const runtime = 'nodejs'

// GET /api/report-pdf?id=<id of a shared report, or of a result from the last 10 minutes> — server-rendered, printable evidence pack.
// Served as text/html with print styles so "Save as PDF" from any browser
// produces the document without a headless-Chrome dependency.
export async function GET(request) {
  try {
    const rl = rateLimit(`pdf:${getClientIp(request)}`, 20, 60_000)
    if (!rl.ok) return rateLimitResponse(rl.retryAfterSec)
    const id = new URL(request.url).searchParams.get('id')
    if (!id) return Response.json({ error: 'missing ?id=' }, { status: 400 })
    const result = openReport(id) || getCached(id)
    if (!result) {
      return new Response('<!doctype html><meta charset="utf-8"><p>This report is no longer available. Check the file again to make a new one.</p>', { status: 410, headers: { 'Content-Type': 'text/html' } })
    }
    const html = buildEvidenceHtml(result, { requester: new URL(request.url).searchParams.get('for') || null })
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } })
  } catch (e) {
    return Response.json({ error: String(e?.message || e).slice(0, 200) }, { status: 500 })
  }
}
