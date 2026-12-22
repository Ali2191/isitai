// The site in a real Chrome, used the way a visitor uses it.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { media, photo, startSite, startStandIn } from './helpers.mjs'

const chrome = [process.env.CHROMIUM_PATH, '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => path && existsSync(path))
let standIn, site, browser, page
const problems = []

before(async () => {
  const jpeg = await photo({ seed: 3 }).jpeg().toBuffer()
  standIn = await startStandIn({ '/photo.jpg': { type: 'image/jpeg', body: jpeg } })
  site = await startSite({ HUGGINGFACE_API_KEY: 'x', HUGGINGFACE_URL: standIn.url, ALLOW_INTERNAL_URLS: '1' })
  browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox'] })
  page = await browser.newPage()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', error => problems.push(error.message))
  page.on('console', message => { if (message.type() === 'error') problems.push(message.text()) })
})
after(async () => { await browser?.close(); await site?.stop(); await standIn?.close() })

const file = (body, name = 'photo.jpg', mimeType = 'image/jpeg') => ({ name, mimeType, buffer: body })
const score = async () => { await page.waitForTimeout(1000); return (await page.locator('[aria-label^="AI probability"]').first().innerText()).trim() }

async function openDetector() {
  await page.goto(site.url)
  await page.getByRole('button', { name: 'Analyze an image' }).click()
}

test('upload, details, sharing and feedback', async () => {
  standIn.image = 91
  await openDetector()
  await page.locator('input[type=file]').first().setInputFiles(file(await photo({ seed: 31 }).jpeg().toBuffer()))
  await page.getByRole('button', { name: 'Detect now' }).click()
  await page.getByText('View forensic breakdown').click()
  const shown = await score()
  assert.match(shown, /^(8|9)\d%$/, 'the number counts up to the score and stops there')
  await page.getByText('ai-image-detector-deploy').waitFor()
  await page.getByText('Repeating Patterns').waitFor()
  await page.getByRole('button', { name: 'Correct', exact: true }).click()
  await page.getByText('Thanks for the feedback').waitFor()
  await page.getByRole('button', { name: /share/i }).first().click()
  const link = await page.locator('a[href*="/r/"]').first().getAttribute('href')
  await page.goto(link)
  await page.getByText(`AI probability: ${shown}`).waitFor()
  await page.getByText('Version for printing').click()
  await page.getByText('Forensic Report').first().waitFor()
})

test('a link from the browser extension starts by itself', async () => {
  await page.goto(`${site.url}/?url=${encodeURIComponent(standIn.url + '/photo.jpg')}&auto=1&source=extension`)
  await page.locator('[aria-label^="AI probability"]').first().waitFor()
})

test('local mode sends nothing', async () => {
  await openDetector()
  const before = standIn.asked.length
  const sent = []
  page.on('request', request => { if (request.method() === 'POST') sent.push(request.url()) })
  await page.getByRole('checkbox').first().check()
  await page.locator('input[type=file]').first().setInputFiles(file(await photo({ seed: 41 }).jpeg().toBuffer()))
  await page.getByRole('button', { name: 'Run local analysis' }).click()
  await page.locator('[aria-label^="AI probability"]').first().waitFor()
  assert.deepEqual([sent, standIn.asked.length], [[], before])
})

test('text, audio and video', async () => {
  await page.goto(`${site.url}/isitext`)
  await page.getByLabel('Paste text to analyze').fill('The market was loud and wet this morning. I bought onions from Farid, who still owes me for the radio. '.repeat(4))
  await page.getByRole('button', { name: 'Detect AI text' }).click()
  assert.match(await score(), /^(7|8|9)\d%$/)

  await page.goto(`${site.url}/isitaudio`)
  await page.locator('input[type=file]').first().setInputFiles(file(media(['-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.3'], 'a.mp3'), 'a.mp3', 'audio/mpeg'))
  await page.getByRole('button', { name: 'Detect AI audio' }).click()
  assert.match(await score(), /^\d\d%$/)

  await page.goto(`${site.url}/isvideo`)
  await page.locator('input[type=file]').first().setInputFiles(file(media(['-f', 'lavfi', '-i', 'testsrc=s=320x240:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], 'a.mp4'), 'a.mp4', 'video/mp4'))
  await page.getByRole('button', { name: 'Analyze video' }).click()
  await page.getByText('12 frames sampled').waitFor()
})

test('provenance, comparison and lists', async () => {
  const camera = await photo().withExif({ IFD0: { Make: 'Sony', Model: 'A7' } }).jpeg().toBuffer()
  await page.goto(`${site.url}/provenance`)
  await page.locator('input[type=file]').first().setInputFiles(file(camera))
  await page.getByText('Sony A7').waitFor()

  await page.goto(`${site.url}/compare`)
  await page.locator('input[type=file]').nth(0).setInputFiles(file(camera))
  await page.locator('input[type=file]').nth(1).setInputFiles(file(await photo({ extra: x => (x > 350 ? 60 : 0) }).jpeg().toBuffer()))
  await page.getByRole('button', { name: /compare/i }).last().click()
  await page.getByText(/regions differ/).first().waitFor()

  await page.goto(`${site.url}/bulk-audit`)
  await page.getByLabel('Image URLs to audit, one per line').fill(`${standIn.url}/photo.jpg\n${standIn.url}/missing.jpg`)
  await page.getByRole('button', { name: /^Audit 2/ }).click()
  await page.getByText('HTTP 404').waitFor()
})

test('no page reported an error', () => assert.deepEqual(problems, []))
