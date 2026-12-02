import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { FALLBACK_MODELS, fetchUsage } from '../lib/usage.mjs'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function answer(status, headers = {}, body = {}) {
  return new Response(JSON.stringify(body), { status, headers })
}

const usageHeaders = {
  'anthropic-ratelimit-unified-5h-utilization': '0.345',
  'anthropic-ratelimit-unified-5h-reset': '1796220000',
  'anthropic-ratelimit-unified-7d-utilization': '0.12',
  'anthropic-ratelimit-unified-status': 'allowed'
}

test('uses the configured model', async () => {
  const models = []
  globalThis.fetch = async (_url, init) => {
    models.push(JSON.parse(init.body).model)
    return answer(200, usageHeaders)
  }
  const usage = await fetchUsage('tok', { model: 'claude-haiku-9' })
  assert.deepEqual(models, ['claude-haiku-9'])
  assert.equal(usage.ok, true)
  assert.equal(usage.fiveHour.percent, 34.5)
  assert.equal(usage.sevenDay.percent, 12)
  assert.ok(!('modelMissing' in usage))
})

test('falls back when the model is gone', async () => {
  const models = []
  globalThis.fetch = async (_url, init) => {
    const model = JSON.parse(init.body).model
    models.push(model)
    if (model === 'retired') return answer(404, {}, { error: { message: 'model: retired' } })
    return answer(200, usageHeaders)
  }
  const usage = await fetchUsage('tok', { model: 'retired' })
  assert.deepEqual(models, ['retired', FALLBACK_MODELS[0]])
  assert.equal(usage.ok, true)
})

test('does not retry other errors', async () => {
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return answer(401, {}, { error: { message: 'invalid token' } })
  }
  const usage = await fetchUsage('tok', { model: 'x' })
  assert.equal(calls, 1)
  assert.deepEqual([usage.ok, usage.error], [false, 'invalid token'])
})

test('extra windows in the headers are picked up, overage is not', async () => {
  globalThis.fetch = async () =>
    answer(200, {
      ...usageHeaders,
      'anthropic-ratelimit-unified-7d_fable-utilization': '0.16',
      'anthropic-ratelimit-unified-7d_fable-reset': '1796220000',
      'anthropic-ratelimit-unified-overage-utilization': '0.0'
    })
  const usage = await fetchUsage('tok', { model: 'x', raw: true })
  assert.deepEqual(
    usage.extra.map((w) => [w.name, w.label, w.percent]),
    [['7d_fable', 'Fable', 16]]
  )
  assert.equal(usage.headers['anthropic-ratelimit-unified-7d_fable-utilization'], '0.16')
  assert.equal(usage.headers.model, 'x')
})

test('without extra headers the list is empty and no raw headers are kept', async () => {
  globalThis.fetch = async () => answer(200, usageHeaders)
  const usage = await fetchUsage('tok', { model: 'x' })
  assert.deepEqual(usage.extra, [])
  assert.equal(usage.headers, undefined)
})
