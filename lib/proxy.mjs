// HTTP/HTTPS proxy support.
//
// A proxy setting is `{ https, http, noProxy }`: proxy URLs (http:// or https://,
// optionally with a user name) for https and http targets, and a NO_PROXY-style
// list of exceptions. Passwords never live in these objects on disk: store.mjs
// keeps them in the secret store and passes them in when a URL is needed.
//
// Two consumers:
//   - Claude Code, through HTTPS_PROXY / HTTP_PROXY / NO_PROXY (envFor)
//   - the plugin's own requests to api.anthropic.com (proxiedFetch), because
//     Node's fetch ignores those variables.
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

export const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']

/**
 * Validates a proxy URL and splits off its password.
 * Returns `{ url, password }` where `url` keeps the user name but no password.
 */
export function parseProxyUrl(input) {
  const text = String(input ?? '').trim()
  if (!text) throw new Error('empty proxy URL')
  // "host:port" is common shorthand for an http proxy.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let url
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`not a valid proxy URL: ${text}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported proxy scheme ${url.protocol} (use http:// or https://)`)
  }
  if (!url.hostname) throw new Error(`proxy URL has no host: ${text}`)
  if (url.pathname !== '/' || url.search || url.hash) throw new Error(`proxy URL must not have a path: ${text}`)
  const password = url.password ? decodeURIComponent(url.password) : null
  url.password = ''
  return { url: url.toString().replace(/\/$/, ''), password }
}

/** Proxy URL with the password put back (for Claude Code and the tunnel). */
export function withPassword(url, password) {
  if (!url) return null
  const parsed = new URL(url)
  if (password && parsed.username) parsed.password = encodeURIComponent(password)
  return parsed.toString().replace(/\/$/, '')
}

/** For display: user name kept, password shown as ***. */
export function redact(url, hasPassword) {
  if (!url) return null
  if (!hasPassword) return url
  const parsed = new URL(url)
  return `${parsed.protocol}//${parsed.username}:***@${parsed.host}`
}

export function normalizeNoProxy(list) {
  return String(list ?? '')
    .split(/[,\s]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .join(',')
}

/** curl-style NO_PROXY matching: `*`, host, .domain / domain (suffix), host:port, IP. */
export function bypassesProxy(targetUrl, noProxy) {
  const list = normalizeNoProxy(noProxy)
  if (!list) return false
  const target = new URL(targetUrl)
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  for (const raw of list.split(',')) {
    if (raw === '*') return true
    let entry = raw
    let entryPort = null
    const portMatch = /^(.*[^:]):(\d+)$/.exec(entry)
    if (portMatch && !entry.includes('::')) {
      entry = portMatch[1]
      entryPort = portMatch[2]
    }
    entry = entry.replace(/^\[|\]$/g, '').replace(/^\*?\./, '.')
    if (entryPort && entryPort !== port) continue
    if (entry.startsWith('.')) {
      if (host.endsWith(entry) || host === entry.slice(1)) return true
    } else if (host === entry || host.endsWith(`.${entry}`)) {
      return true
    }
  }
  return false
}

/** Proxy URL (with password) to use for `targetUrl`, or null for a direct connection. */
export function proxyFor(targetUrl, proxy) {
  if (!proxy) return null
  if (bypassesProxy(targetUrl, proxy.noProxy)) return null
  const protocol = new URL(targetUrl).protocol
  // As curl and Claude Code do: https targets use HTTPS_PROXY, falling back to HTTP_PROXY.
  return protocol === 'https:' ? proxy.https || proxy.http || null : proxy.http || null
}

/**
 * Environment for Claude Code. `proxy` holds URLs with passwords already put back;
 * null means "no proxy": every key is then absent.
 */
export function envFor(proxy) {
  const env = {}
  if (!proxy || (!proxy.https && !proxy.http)) return env
  if (proxy.https) env.HTTPS_PROXY = proxy.https
  if (proxy.http) env.HTTP_PROXY = proxy.http
  const noProxy = normalizeNoProxy(proxy.noProxy)
  if (noProxy) env.NO_PROXY = noProxy
  return env
}

// ---------- requests through a proxy ----------

function connectTunnel(proxyUrl, host, port, timeoutMs) {
  const proxy = new URL(proxyUrl)
  const headers = { Host: `${host}:${port}` }
  if (proxy.username) {
    const user = decodeURIComponent(proxy.username)
    const pass = decodeURIComponent(proxy.password)
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
  }
  const transport = proxy.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const request = transport.request({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
      timeout: timeoutMs,
      servername: proxy.hostname
    })
    request.once('connect', (response, socket) => {
      if (response.statusCode === 200) return resolve(socket)
      socket.destroy()
      const why = response.statusCode === 407 ? 'proxy authentication failed (407)' : `proxy refused CONNECT (HTTP ${response.statusCode})`
      reject(new Error(why))
    })
    request.once('timeout', () => request.destroy(new Error('proxy connection timed out')))
    request.once('error', (error) => reject(new Error(`proxy ${proxy.host}: ${error.message}`)))
    request.end()
  })
}

/**
 * fetch() that honours a proxy setting. Without a proxy for the target it is the
 * plain global fetch. Through a proxy it tunnels with CONNECT and returns a
 * standard Response (status, headers, body), which is all the callers use.
 */
export async function proxiedFetch(url, init = {}, proxy = null, { tlsOptions = {} } = {}) {
  const proxyUrl = proxyFor(url, proxy)
  if (!proxyUrl) return fetch(url, init)
  const target = new URL(url)
  if (target.protocol !== 'https:') throw new Error('only https targets are tunnelled')
  const timeoutMs = 20_000
  const port = Number(target.port || 443)
  const socket = await connectTunnel(proxyUrl, target.hostname, port, timeoutMs)
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: target.hostname,
        port,
        method: init.method ?? 'GET',
        path: `${target.pathname}${target.search}`,
        headers: { ...(init.headers ?? {}), Host: target.host },
        createConnection: () => tls.connect({ ...tlsOptions, socket, servername: target.hostname }),
        timeout: timeoutMs,
        signal: init.signal
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(response.headers)) {
            for (const one of [].concat(value)) headers.append(name, String(one))
          }
          const status = response.statusCode
          const body = [101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks)
          resolve(new Response(body, { status, headers }))
        })
        response.on('error', reject)
      }
    )
    request.once('timeout', () => request.destroy(new Error('request through proxy timed out')))
    request.once('error', reject)
    if (init.body) request.write(init.body)
    request.end()
  })
}
