import { ContentShell, H2, P, UL, seo } from '../content'

export const metadata = seo({
  title: 'IsItAI Public API — AI Image Detection Endpoint',
  description: 'Use the IsItAI /api/detect endpoint programmatically: multipart uploads and URL mode, response schema, rate limits, and optional API-key auth.',
  path: '/api-guide',
})

const code = { background: '#fafafa', border: '1px solid #e3e3e3', borderRadius: '8px', padding: '14px 16px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '0.8rem', color: '#161616', overflowX: 'auto', lineHeight: 1.6, whiteSpace: 'pre', display: 'block', marginBottom: '1rem' }

export default function ApiGuide() {
  return (
    <ContentShell breadcrumb="API guide">
      <h1 style={{ fontSize: 'clamp(1.8rem,5vw,2.6rem)', fontWeight: 900, letterSpacing: '-0.03em', margin: '0 0 1rem', lineHeight: 1.15 }}>IsItAI Public API</h1>
      <P>One endpoint, JSON in / JSON out. No account required; set an <code style={{ color: '#161616' }}>ISITAI_API_KEY</code> server-side to raise rate limits for trusted callers.</P>

      <H2>POST /api/detect</H2>
      <P><strong>Mode 1 — file upload (multipart):</strong></P>
      <code style={code}>{`curl -X POST https://isitai-gilt.vercel.app/api/detect \\
  -F "image=@photo.jpg"`}</code>
      <P><strong>Mode 2 — URL (JSON):</strong></P>
      <code style={code}>{`curl -X POST https://isitai-gilt.vercel.app/api/detect \\
  -H "Content-Type: application/json" \\
  -d '{"url":"https://example.com/photo.jpg"}'`}</code>
      <P><strong>Optional API key header:</strong></P>
      <code style={code}>{`-H "Authorization: Bearer YOUR_KEY"   # raises the limit`}</code>

      <H2>Response shape</H2>
      <code style={code}>{`{
  "id": "3f9a1c…",              // content hash prefix — reuse via GET /api/detect?id=
  "score": 87,                   // 0-100 probability the image is AI-generated
  "band": { "lo": 72, "hi": 100, "label": "72–100%" },
  "verdict": { "level": "definitive-ai", "emoji": "🤖",
               "color": "#ef4444", "line1": "This image is AI-generated" },
  "confidence": "high",          // high | medium | low
  "degraded": false,             // true => not every AI model answered
  "layers": {
    "models":     { available, degraded, combined, results[], disagreement },
    "metadata":   { score, verdict, signals[] },   // EXIF · XMP · C2PA · saved prompts
    "dimensions": { score, signals[] },
    "structure":  { score, signals[] },            // how the file was saved
    "pixels":     { score, signals[] }             // frequencies · grain
  },
  "cached": false
}`}</code>
      <P>Every signal object carries <code style={{ color: '#161616' }}>why</code>: a plain-language explanation of what was flagged and its evidentiary weight.</P>

      <H2>Related endpoints</H2>
      <UL items={[
        'GET /api/detect?id=… — fetch a cached result by id (results only, never images).',
        'POST /api/compare — multipart original + suspected images; returns changed-region tiles, metadata deltas, and compression differences.',
        'POST /api/video — multipart video; samples keyframes and reports temporal consistency and frame-level evidence.',
        'POST /api/audio — multipart audio with optional reference field for bounded spectral voice consistency evidence.',
        'POST /api/report — create a shareable 7-day report (link: /r/<id>); accepts the same inputs.',
        'POST /api/feedback — send { score, verdict, judgement } to calibrate accuracy.',
        'GET /api/status — which models are active, and usage counters (no per-user data).',
        'POST /api/text — {"text": "..."}, at least 40 words.',
        'POST /api/provenance — multipart field file; camera data and Content Credentials.',
        'POST /api/bulk — {"urls": [...]} or CSV, up to 50 image links.',
      ]} />

      <H2>Limits & rules</H2>
      <UL items={[
        'Anonymous: 12 detections/min per IP (429 + retryAfter when exceeded).',
        'Images up to 10 MB: JPEG, PNG, WebP, AVIF, GIF and TIFF. This site accepts uploads up to 4.5 MB, so send a link for larger ones.',
        'URL mode rejects private/internal addresses (SSRF protection) and non-image responses.',
        'Images are processed transiently and never stored — results are cached for 10 minutes.',
      ]} />
    </ContentShell>
  )
}
