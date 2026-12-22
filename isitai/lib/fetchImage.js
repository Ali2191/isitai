// Downloads a file that a visitor linked to. The address is checked again at the moment of connecting,
// on every redirect, so a public name cannot lead to a machine inside our own network.
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns'
import { BlockList, isIP } from 'node:net'

export const MAX_BYTES = 10 * 1024 * 1024

const internal = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) internal.addSubnet(address, bits, 'ipv4')
for (const [address, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  internal.addSubnet(address, bits, 'ipv6')
}

export function isInternal(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return isInternal(mapped[1])
  const family = isIP(address)
  return !family || internal.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

class FetchError extends Error {
  constructor(message, status) { super(message); this.status = status }
}

const allowInternal = () => process.env.ALLOW_INTERNAL_URLS === '1' // for the tests

function lookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(new FetchError('That address does not exist', 422))
    if (!allowInternal() && addresses.some(({ address }) => isInternal(address))) {
      return callback(new FetchError('Internal addresses are not allowed', 400))
    }
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0].address, addresses[0].family)
  })
}

function get(url, accept, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http
    const headers = { 'User-Agent': 'IsItAI/1.0 (+https://github.com/Ali2191/isitai)', Accept: accept }
    const request = client.get(url, { headers, lookup, signal }, response => {
      const { statusCode: status, headers: got } = response
      if ([301, 302, 303, 307, 308].includes(status) && got.location) {
        response.destroy()
        return resolve({ redirect: got.location })
      }
      if (status !== 200) { response.destroy(); return reject(new FetchError(`The site answered with HTTP ${status}`, 422)) }
      const tooLarge = () => {
        response.destroy()
        reject(new FetchError(`The file is too large (the limit is ${Math.round(maxBytes / 1024 / 1024)} MB)`, 413))
      }
      if (Number(got['content-length']) > maxBytes) return tooLarge()
      const chunks = []
      let size = 0
      response.on('data', chunk => { size += chunk.length; if (size > maxBytes) tooLarge(); else chunks.push(chunk) })
      response.on('end', () => resolve({ buffer: Buffer.concat(chunks), mimeType: (got['content-type'] || '').split(';')[0].trim().toLowerCase() }))
      response.on('error', reject)
    })
    request.on('error', reject)
  })
}

/** Returns { buffer, mimeType }, or { error, status } with a message for the visitor. */
export async function fetchImageFromUrl(link, { maxBytes = MAX_BYTES, timeoutMs = 12_000, kinds = ['image'] } = {}) {
  const signal = AbortSignal.timeout(timeoutMs)
  const accept = kinds.map(kind => `${kind}/*`).join(',')
  try {
    let url = parse(link)
    for (let hop = 0; hop <= 4; hop++) {
      const answer = await get(url, accept, maxBytes, signal)
      if (answer.redirect) { url = parse(answer.redirect, url); continue }
      if (!kinds.some(kind => answer.mimeType.startsWith(`${kind}/`))) throw new FetchError(`The link did not return ${kinds.length > 1 ? 'a video or image' : 'an image'}`, 415)
      if (answer.buffer.length < 32) throw new FetchError('The file is empty', 422)
      return answer
    }
    throw new FetchError('The link redirects too many times', 422)
  } catch (error) {
    if (error instanceof FetchError) return { error: error.message, status: error.status }
    if (signal.aborted) return { error: 'The site took too long to answer', status: 422 }
    return { error: `Could not download the file (${error.code || error.message})`.slice(0, 160), status: 422 }
  }
}

function parse(link, base) {
  let url
  try { url = new URL(link, base) } catch { throw new FetchError('That is not a valid link', 400) }
  if (!['http:', 'https:'].includes(url.protocol)) throw new FetchError('Only http and https links work', 400)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && !allowInternal() && isInternal(host)) throw new FetchError('Internal addresses are not allowed', 400)
  return url
}
