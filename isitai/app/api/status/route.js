import { getActiveCalibration, getCalibrationStats } from '../../../lib/calibration'
import { registryStats } from '../../../lib/registry'
import { snapshot } from '../../../lib/metrics'
import { chosenModels } from '../../../lib/analyze'
import { breakerSnapshot } from '../../../lib/providers'
import { hasFfmpeg } from '../../../lib/ffmpeg'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// GET /api/status — machine-readable health feed .
export async function GET() {
  const models = chosenModels()
  const modelsConfigured = models.length > 0 || !!process.env.MODEL_WORKER_URL
  let calibration = null, accuracy = null, registry = null
  try { calibration = await getActiveCalibration() } catch { /* optional */ }
  try { accuracy = await getCalibrationStats() } catch { /* optional */ }
  try { registry = await registryStats() } catch { /* optional */ }
  return Response.json({
    service: 'IsItAI',
    version: '1.2.0',
    time: new Date().toISOString(),
    overall: modelsConfigured ? 'operational' : 'degraded',
    notice: modelsConfigured ? null : 'No AI model is set up here. The checks of the file and its pixels are active.',
    components: {
      models: models.map(model => ({ name: model.name, provider: model.provider })),
      breakers: breakerSnapshot(),
      selfHostedWorker: { enabled: !!process.env.MODEL_WORKER_URL },
      ffmpeg: { available: await hasFfmpeg() },
    },
    calibration: calibration ? { computedAt: calibration.computedAt, samples: calibration.samples } : null,
    accuracyLast30d: accuracy ? { agreementPct: accuracy.agreementPct, samples: accuracy.total } : null,
    registry,
    metrics: snapshot(),
  }, { headers: { 'Cache-Control': 'no-store' } })
}
