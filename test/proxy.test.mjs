import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { after, before, test } from 'node:test'
import {
  bypassesProxy,
  envFor,
  normalizeNoProxy,
  parseProxyUrl,
  proxiedFetch,
  proxyFor,
  redact,
  withPassword
} from '../lib/proxy.mjs'

test('parseProxyUrl splits off the password and accepts host:port', () => {
  assert.deepEqual(parseProxyUrl('http://bob:s%40cret@proxy.local:3128'), {
    url: 'http://bob@proxy.local:3128',
    password: 's@cret'
  })
  assert.deepEqual(parseProxyUrl('10.0.0.1:8080'), { url: 'http://10.0.0.1:8080', password: null })
  assert.throws(() => parseProxyUrl('socks5://x:1'), /unsupported proxy scheme/)
  assert.throws(() => parseProxyUrl('http://x:1/path'), /must not have a path/)
  assert.throws(() => parseProxyUrl(''), /empty/)
})

test('password goes back in encoded and is hidden for display', () => {
  assert.equal(withPassword('http://bob@p:1', 'a@b:c'), 'http://bob:a%40b%3Ac@p:1')
  assert.equal(withPassword('http://p:1', 'ignored'), 'http://p:1')
  assert.equal(redact('http://bob@p:1', true), 'http://bob:***@p:1')
  assert.equal(redact('http://p:1', false), 'http://p:1')
})

test('NO_PROXY matching follows curl', () => {
  const list = 'localhost, .corp.example ,10.1.2.3,api.internal:8443'
  assert.equal(normalizeNoProxy(list), 'localhost,.corp.example,10.1.2.3,api.internal:8443')
  assert.ok(bypassesProxy('https://localhost/x', list))
  assert.ok(bypassesProxy('https://git.corp.example/x', list))
  assert.ok(bypassesProxy('https://corp.example/x', list))
  assert.ok(bypassesProxy('http://10.1.2.3/', list))
  assert.ok(bypassesProxy('https://api.internal:8443/', list))
  assert.ok(!bypassesProxy('https://api.internal/', list))
  assert.ok(!bypassesProxy('https://api.anthropic.com/', list))
  assert.ok(bypassesProxy('https://sub.example.com/', 'example.com'))
  assert.ok(!bypassesProxy('https://notexample.com/', 'example.com'))
  assert.ok(bypassesProxy('https://anything/', '*'))
})

test('https targets use the https proxy, then the http one', () => {
  assert.equal(proxyFor('https://a/', { https: 'S', http: 'H' }), 'S')
  assert.equal(proxyFor('https://a/', { http: 'H' }), 'H')
  assert.equal(proxyFor('http://a/', { https: 'S' }), null)
  assert.equal(proxyFor('https://a/', { https: 'S', noProxy: 'a' }), null)
  assert.equal(proxyFor('https://a/', null), null)
})

test('envFor builds Claude Code variables', () => {
  assert.deepEqual(envFor(null), {})
  assert.deepEqual(envFor({ https: 'http://u:p@h:1', noProxy: 'a b' }), { HTTPS_PROXY: 'http://u:p@h:1', NO_PROXY: 'a,b' })
})

// ---- a real CONNECT tunnel to a local https server ----

let target
let proxy
let targetPort
let proxyPort
const seen = { connects: [], auth: [] }
let ca

before(async () => {
  const [key, cert] = await Promise.all([
    readFile(new URL('./fixtures/localhost-key.pem', import.meta.url)),
    readFile(new URL('./fixtures/localhost-cert.pem', import.meta.url))
  ])
  ca = cert
  target = https.createServer({ key, cert }, (request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json', 'x-echo-method': request.method })
      response.end(JSON.stringify({ path: request.url, body, auth: request.headers.authorization ?? null }))
    })
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  targetPort = target.address().port

  proxy = http.createServer((_req, res) => res.writeHead(405).end())
  proxy.on('connect', (request, client) => {
    seen.connects.push(request.url)
    seen.auth.push(request.headers['proxy-authorization'] ?? null)
    if (request.headers['proxy-authorization'] !== `Basic ${Buffer.from('bob:s@cret').toString('base64')}`) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    const [, port] = request.url.split(':')
    const upstream = net.connect(Number(port), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.on('error', () => client.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  proxyPort = proxy.address().port
})

after(() => {
  target.close()
  proxy.close()
})

test('requests tunnel through an authenticated proxy', async () => {
  const setting = { https: withPassword(`http://bob@127.0.0.1:${proxyPort}`, 's@cret') }
  const response = await proxiedFetch(
    `https://localhost:${targetPort}/v1/messages?x=1`,
    { method: 'POST', headers: { Authorization: 'Bearer t', 'content-type': 'application/json' }, body: '{"a":1}' },
    setting,
    { tlsOptions: { ca } }
  )
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-echo-method'), 'POST')
  assert.deepEqual(await response.json(), { path: '/v1/messages?x=1', body: '{"a":1}', auth: 'Bearer t' })
  assert.equal(seen.connects.at(-1), `localhost:${targetPort}`)
})

test('a wrong proxy password is reported clearly', async () => {
  const setting = { https: withPassword(`http://bob@127.0.0.1:${proxyPort}`, 'wrong') }
  await assert.rejects(
    proxiedFetch(`https://localhost:${targetPort}/`, {}, setting, { tlsOptions: { ca } }),
    /proxy authentication failed \(407\)/
  )
})

test('an unreachable proxy names the proxy', async () => {
  await assert.rejects(
    proxiedFetch(`https://localhost:${targetPort}/`, {}, { https: 'http://127.0.0.1:1' }, { tlsOptions: { ca } }),
    /proxy 127\.0\.0\.1:1/
  )
})
