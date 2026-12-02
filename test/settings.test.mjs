import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULTS, MIN_POLL_MINUTES, loadSettings, parseSettings, setSetting } from '../lib/settings.mjs'

test('defaults when nothing is set', () => {
  assert.deepEqual(parseSettings({}, {}), { ...DEFAULTS })
})

test('bad values fall back instead of breaking the plugin', () => {
  const s = parseSettings({ usagePollMinutes: 'soon', probeModel: 'rm -rf /' }, {})
  assert.deepEqual(s, { ...DEFAULTS })
})

test('polling is clamped to the minimum, and 0 turns it off', () => {
  assert.equal(parseSettings({ usagePollMinutes: 1 }, {}).usagePollMinutes, MIN_POLL_MINUTES)
  assert.equal(parseSettings({ usagePollMinutes: 0 }, {}).usagePollMinutes, 0)
  assert.equal(parseSettings({ usagePollMinutes: 15 }, {}).usagePollMinutes, 15)
})

test('environment variables win over the file', () => {
  const s = parseSettings(
    { usagePollMinutes: 15, probeModel: 'a' },
    { CLAUDE_ACCOUNTS_POLL_MINUTES: '30', CLAUDE_ACCOUNTS_PROBE_MODEL: 'claude-haiku-9' }
  )
  assert.deepEqual(s, { usagePollMinutes: 30, probeModel: 'claude-haiku-9' })
})

test('setSetting validates, writes and resets', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-accounts-settings-'))
  try {
    const path = join(dir, 'config.json')
    await writeFile(path, '{ broken')
    assert.deepEqual(await loadSettings(path), parseSettings({}))
    await setSetting(path, 'usagePollMinutes', '20')
    assert.equal((await loadSettings(path)).usagePollMinutes, 20)
    await assert.rejects(setSetting(path, 'probeModel', 'bad model'), /invalid value/)
    await assert.rejects(setSetting(path, 'nope', '1'), /unknown setting/)
    await setSetting(path, 'usagePollMinutes', 'default')
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
