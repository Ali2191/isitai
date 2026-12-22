// Asks every model that is set up about a small test picture and a text, to see if the keys work.
//   npm run check-models
import { existsSync } from 'node:fs'
import sharp from 'sharp'

for (const file of ['.env.local', '.env']) if (existsSync(file)) process.loadEnvFile(file)
const { chosenModels, runModels } = await import('../lib/analyze.js')
const { classifyText } = await import('../lib/providers.js')

if (!chosenModels().length && !process.env.MODEL_WORKER_URL) {
  console.error('No model is set up. Add HUGGINGFACE_API_KEY to .env.local.')
  process.exit(1)
}
const picture = await sharp({ create: { width: 512, height: 512, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 }, background: '#888' } }).jpeg().toBuffer()
const { models, failed } = await runModels(picture, 'image/jpeg')
for (const model of models) console.log(`ok      ${model.name} (${model.provider}): ${model.aiScore}%`)
for (const problem of failed) console.log(`failed  ${problem}`)
if (process.env.HUGGINGFACE_API_KEY) {
  await classifyText('I missed the bus again, so I walked. '.repeat(12)).then(
    ({ name, aiScore }) => console.log(`ok      ${name}: ${aiScore}%`),
    error => { console.log(`failed  text: ${error.message}`); failed.push('text') },
  )
}
process.exit(failed.length ? 1 : 0)
