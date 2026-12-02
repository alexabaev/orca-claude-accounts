import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'claude-accounts-proxy-'))
process.env.CLAUDE_ACCOUNTS_ROOT = root
process.env.CLAUDE_ACCOUNTS_SKIP_CHECK = '1'
process.env.CLAUDE_ACCOUNTS_SECRET_BACKEND = 'file'
const store = await import('../lib/store.mjs')
const { overrideEnv } = await import('../lib/run.mjs')

after(async () => {
  for (const key of ['CLAUDE_ACCOUNTS_ROOT', 'CLAUDE_ACCOUNTS_SKIP_CHECK', 'CLAUDE_ACCOUNTS_SECRET_BACKEND']) delete process.env[key]
  await rm(root, { recursive: true, force: true })
})

const settingsEnv = async () => JSON.parse(await readFile(store.claudeSettingsPath(), 'utf8')).env ?? {}

test('proxies reach settings.json, per account, and the user\'s own values come back', async () => {
  await mkdir(join(root, '.claude'), { recursive: true })
  await writeFile(store.claudeSettingsPath(), JSON.stringify({ env: { HTTPS_PROXY: 'http://mine:1', KEEP: 'x' } }))
  await store.addAccount('Work', 'sk-ant-oat01-aaaa')
  await store.addAccount('Home', 'sk-ant-oat01-bbbb')
  await store.useAccount('1')
  assert.equal((await settingsEnv()).HTTPS_PROXY, 'http://mine:1', 'nothing changes until a proxy is set')

  await store.setProxy('global', {
    https: 'http://bob@corp:3128',
    http: 'http://bob@corp:3128',
    noProxy: 'localhost .corp',
    passwords: { https: 'p@ss', http: 'p@ss' }
  })
  let env = await settingsEnv()
  assert.equal(env.HTTPS_PROXY, 'http://bob:p%40ss@corp:3128')
  assert.equal(env.NO_PROXY, 'localhost,.corp')
  assert.equal(env.KEEP, 'x')
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-aaaa')

  // Passwords stay out of every JSON file.
  const dataDir = store.configDir()
  for (const name of (await readdir(dataDir)).filter((n) => n.endsWith('.json'))) {
    assert.ok(!(await readFile(join(dataDir, name), 'utf8')).includes('p@ss'), `${name} holds a password`)
  }

  await store.setProxy('2', { https: 'https://eu:8443' })
  await store.useAccount('2')
  env = await settingsEnv()
  assert.equal(env.HTTPS_PROXY, 'https://eu:8443')
  assert.equal(env.HTTP_PROXY, undefined, 'only what this account sets')
  assert.equal(env.NO_PROXY, undefined)

  await store.setProxyMode('2', 'off')
  assert.equal((await settingsEnv()).HTTPS_PROXY, 'http://mine:1', 'off gives the user\'s own value back')
  assert.equal(await store.resolveProxy((await store.loadMetadata()).accounts[1]), null)

  await store.setProxyMode('2', 'inherit')
  assert.equal((await settingsEnv()).HTTPS_PROXY, 'http://bob:p%40ss@corp:3128')

  await store.useNone()
  env = await settingsEnv()
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.HTTPS_PROXY, 'http://bob:p%40ss@corp:3128', 'the default login uses the global proxy')

  await store.setProxyMode('global', 'off')
  env = await settingsEnv()
  assert.deepEqual(env, { HTTPS_PROXY: 'http://mine:1', KEEP: 'x' })
  assert.deepEqual(await store.readEnvBackup(), {})
  assert.deepEqual(await readdir(join(dataDir, 'tokens')).then((names) => names.filter((n) => n.startsWith('proxy-'))), [])
})

test('a run session gets its own proxy, or the user\'s value instead of a leaked one', () => {
  const backup = { HTTPS_PROXY: 'http://mine:1', HTTP_PROXY: null }
  assert.deepEqual(overrideEnv('t', null, backup), { CLAUDE_CODE_OAUTH_TOKEN: 't', HTTPS_PROXY: 'http://mine:1', HTTP_PROXY: '' })
  assert.deepEqual(overrideEnv('t', { https: 'http://p:1' }, backup), { CLAUDE_CODE_OAUTH_TOKEN: 't', HTTPS_PROXY: 'http://p:1', HTTP_PROXY: '' })
  assert.deepEqual(overrideEnv('t', null, {}), { CLAUDE_CODE_OAUTH_TOKEN: 't' })
})

test('usage checks go through the account\'s proxy', async () => {
  await store.setProxy('1', { https: 'http://127.0.0.1:1' })
  const [work] = await store.refreshUsage('1')
  assert.equal(work.usage.ok, false)
  assert.match(work.usage.error, /proxy 127\.0\.0\.1:1/)
  await store.setProxyMode('1', 'inherit')
})

test('bad input is refused before anything is stored', async () => {
  await assert.rejects(store.setProxy('global', { https: 'socks5://x:1' }), /unsupported proxy scheme/)
  await assert.rejects(store.setProxy('global', {}), /https and\/or http/)
  await assert.rejects(store.setProxy('global', { https: 'http://x:1', passwords: { https: 'pw' } }), /no user name/)
  assert.equal(await store.readGlobalProxy(), null)
})

test('a second proxy with the same user name shares the saved password', async () => {
  await store.setProxy('global', { https: 'http://bob@a:1', http: 'http://bob@a:1', passwords: { https: 'pw', http: 'pw' } })
  // Edit: http moves elsewhere, no password typed (the UI keeps the saved one).
  await store.setProxy('global', { https: 'http://bob@a:1', http: 'http://bob@b:2' })
  const proxy = await store.resolveProxy(null)
  assert.equal(proxy.https, 'http://bob:pw@a:1')
  assert.equal(proxy.http, 'http://bob:pw@b:2')
  // A different user name does not borrow it.
  await store.setProxy('global', { https: 'http://bob@a:1', http: 'http://eve@b:2' })
  assert.equal((await store.resolveProxy(null)).http, 'http://eve@b:2')
  await store.setProxyMode('global', 'off')
})
