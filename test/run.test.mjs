import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { launchPlan, sweepStale, writeOverride } from '../lib/run.mjs'

test('the token reaches claude through --settings and the environment', () => {
  const plan = launchPlan('sk-ant-oat01-x', '/tmp/o.json', ['--continue'], { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'old' })
  assert.deepEqual(plan.args, ['--settings', '/tmp/o.json', '--continue'])
  assert.equal(plan.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-x')
  assert.equal(plan.env.PATH, '/bin')
})

test('the override file is private and holds only the token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-accounts-run-'))
  try {
    const path = await writeOverride('sk-ant-oat01-y', dir)
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-y' } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('files of finished sessions are swept, live ones stay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-accounts-run-'))
  try {
    await writeFile(join(dir, 'session-999999999.json'), '{}')
    await writeFile(join(dir, `session-${process.pid}.json`), '{}')
    await writeFile(join(dir, 'other.txt'), '')
    await sweepStale(dir)
    assert.deepEqual((await readdir(dir)).sort(), ['other.txt', `session-${process.pid}.json`])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
