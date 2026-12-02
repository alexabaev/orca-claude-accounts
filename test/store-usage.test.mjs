import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = await mkdtemp(join(tmpdir(), 'claude-accounts-usage-'))
process.env.CLAUDE_ACCOUNTS_ROOT = root
process.env.CLAUDE_ACCOUNTS_SKIP_CHECK = '1'
const store = await import('../lib/store.mjs')

const realFetch = globalThis.fetch
after(async () => {
  globalThis.fetch = realFetch
  delete process.env.CLAUDE_ACCOUNTS_ROOT
  delete process.env.CLAUDE_ACCOUNTS_SKIP_CHECK
  await rm(root, { recursive: true, force: true })
})

test('a slow usage probe does not undo a change made meanwhile', async () => {
  await store.addAccount('One', 'sk-ant-oat01-aaaa')
  await store.addAccount('Two', 'sk-ant-oat01-bbbb')
  await store.writeSetting('probeModel', 'claude-haiku-9')
  let model
  // Both probes run at once; only the first one plays "another process".
  let meanwhile = null
  globalThis.fetch = async (_url, init) => {
    model = JSON.parse(init.body).model
    meanwhile ??= (async () => {
      await store.renameAccount('1', 'Renamed')
      await store.addAccount('Three', 'sk-ant-oat01-cccc')
    })()
    await meanwhile
    return new Response('{}', {
      status: 200,
      headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.5' }
    })
  }
  const read = await store.refreshUsage()
  assert.equal(model, 'claude-haiku-9')
  assert.deepEqual(read.map((a) => a.label), ['Renamed', 'Two'])
  const meta = await store.loadMetadata()
  assert.deepEqual(meta.accounts.map((a) => a.label), ['Renamed', 'Two', 'Three'])
  assert.equal(meta.accounts[0].usage.fiveHour.percent, 50)
  assert.equal(meta.accounts[2].usage, null)
  assert.equal(store.oldestUsageAt(meta), 0, 'an account without a reading makes usage due')
})

test('raw headers go back to the caller but never to disk', async () => {
  globalThis.fetch = async () =>
    new Response('{}', { status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.2' } })
  const [read] = await store.refreshUsage('2', { raw: true })
  assert.equal(read.usage.headers['anthropic-ratelimit-unified-5h-utilization'], '0.2')
  const saved = (await store.loadMetadata()).accounts.find((a) => a.label === 'Two')
  assert.equal(saved.usage.headers, undefined)
  assert.equal(saved.usage.fiveHour.percent, 20)
})
