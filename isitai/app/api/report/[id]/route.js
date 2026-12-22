import { openReport } from '../../../../lib/reportLink'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// GET /api/report/[id]: the report that a shared link carries
export async function GET(_request, { params }) {
  const report = openReport((await params).id)
  if (!report) return Response.json({ error: 'This report link is not complete, or it is older than seven days.' }, { status: 404 })
  return Response.json(report)
}
