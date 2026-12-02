import assert from 'node:assert/strict'
import { test } from 'node:test'
import { statusBarFor } from '../lib/status-bar.mjs'

const account = (overrides) => ({ label: 'Work', active: true, daysLeft: 200, expiry: 'ok', ...overrides })

test('no active account shows the default login', () => {
  const item = statusBarFor({ drift: false, accounts: [account({ active: false })] })
  assert.equal(item.text, 'Claude: default login')
  assert.equal(item.tone, 'neutral')
})

test('active account is shown by label', () => {
  const item = statusBarFor({ drift: false, accounts: [account()] })
  assert.deepEqual([item.id, item.text, item.tone], ['account', 'Claude: Work', 'neutral'])
})

test('a token close to expiry warns and an expired one is danger', () => {
  assert.equal(statusBarFor({ drift: false, accounts: [account({ expiry: 'soon', daysLeft: 5 })] }).tone, 'warning')
  const expired = statusBarFor({ drift: false, accounts: [account({ expiry: 'expired', daysLeft: -2 })] })
  assert.equal(expired.tone, 'danger')
  assert.match(expired.tooltip, /expired 2d ago/)
})

test('drift warns even when the token is fine', () => {
  assert.equal(statusBarFor({ drift: true, accounts: [account()] }).tone, 'warning')
})

test('a long label is shortened', () => {
  const item = statusBarFor({ drift: false, accounts: [account({ label: 'x'.repeat(60) })] })
  assert.ok(item.text.length <= 'Claude: '.length + 24)
  assert.ok(item.text.endsWith('…'))
})

const NOW = Date.parse('2026-12-02T12:00:00Z')
const usage = (five, seven, extra = {}) => ({
  at: '2026-12-02T11:55:00Z',
  fiveHour: five === null ? null : { percent: five, resetsAt: '2026-12-02T14:30:00Z' },
  sevenDay: seven === null ? null : { percent: seven, resetsAt: '2026-12-05T12:00:00Z' },
  status: 'allowed',
  ...extra
})

test('usage of the active account joins the label', () => {
  const item = statusBarFor({ drift: false, accounts: [account({ usage: usage(34, 12) })] }, NOW)
  assert.equal(item.text, 'Claude: Work · 5h 34% · 7d 12%')
  assert.equal(item.tone, 'neutral')
  assert.match(item.tooltip, /5h 34% \(resets in 2h 30m\) · 7d 12% \(resets \S+ \d\d?:\d\d( [AP]M)?\) — checked 5m ago/)
})

test('a high 7-day window warns', () => {
  const item = statusBarFor({ drift: false, accounts: [account({ usage: usage(20, 85) })] }, NOW)
  assert.equal(item.text, 'Claude: Work · 5h 20% · 7d 85%')
  assert.equal(item.tone, 'warning')
})

test('80 % warns and a reached limit is danger', () => {
  assert.equal(statusBarFor({ drift: false, accounts: [account({ usage: usage(80, 10) })] }, NOW).tone, 'warning')
  const limited = statusBarFor(
    { drift: false, accounts: [account({ usage: usage(100, 40, { status: 'rejected' }) })] },
    NOW
  )
  assert.equal(limited.tone, 'danger')
  assert.ok(limited.text.endsWith('⛔'))
})

test('usage never hides a worse token state', () => {
  const item = statusBarFor(
    { drift: false, accounts: [account({ expiry: 'expired', daysLeft: -1, usage: usage(10, 10) })] },
    NOW
  )
  assert.equal(item.tone, 'danger')
})

test('a missing window is left out', () => {
  const item = statusBarFor({ drift: false, accounts: [account({ usage: usage(null, 40) })] }, NOW)
  assert.equal(item.text, 'Claude: Work · 7d 40%')
})

test('only usage of the active account counts', () => {
  const item = statusBarFor(
    { drift: false, accounts: [account({ active: false, usage: usage(99, 99) }), account({ label: 'Home' })] },
    NOW
  )
  assert.equal(item.text, 'Claude: Home')
})

test('a failed usage check shows up instead of silently vanishing', () => {
  const item = statusBarFor(
    {
      drift: false,
      accounts: [account({ usageError: { at: '2026-12-02T11:58:00Z', error: 'could not reach api.anthropic.com (proxy p:1: ECONNREFUSED)' } })]
    },
    NOW
  )
  assert.equal(item.text, 'Claude: Work · usage ?')
  assert.equal(item.tone, 'warning')
  assert.match(item.tooltip, /usage check failed \(2m ago\): could not reach api\.anthropic\.com \(proxy p:1/)
})

test('extra windows such as Fable join the bar', () => {
  const u = usage(26, 12)
  u.extra = [{ name: '7d_fable', label: 'Fable', percent: 16, resetsAt: '2026-12-05T12:00:00Z' }]
  const item = statusBarFor({ drift: false, accounts: [account({ usage: u })] }, NOW)
  assert.equal(item.text, 'Claude: Work · 5h 26% · 7d 12% · Fable 16%')
  assert.match(item.tooltip, /Fable 16% \(resets \S+ \d\d?:\d\d( [AP]M)?\)/)
})

test('a remote host that missed the switch is flagged', () => {
  const item = statusBarFor(
    { drift: false, remotes: [{ host: 'srv', ok: false }, { host: 'ok-box', ok: true }], accounts: [account()] },
    NOW
  )
  assert.equal(item.text, 'Claude: Work · ⚠ srv')
  assert.equal(item.tone, 'warning')
  assert.match(item.tooltip, /not synced to srv/)
})

test('a plugin that is turned off says so', () => {
  const item = statusBarFor({ drift: false, off: true, accounts: [account({ active: false })] }, NOW)
  assert.equal(item.text, 'Claude: off')
})

test('a weekly reset reads as weekday and time, rounded to the minute', () => {
  const u = usage(10, 10)
  // 40 s before midnight local time on a Monday, three days ahead.
  const monday = new Date(NOW + 3 * 86_400_000)
  monday.setHours(23, 59, 40, 0)
  u.sevenDay.resetsAt = monday.toISOString()
  const item = statusBarFor({ drift: false, accounts: [account({ usage: u })] }, NOW)
  const midnight = new Date(monday.getTime() + 20_000)
  const expected = `${midnight.toLocaleDateString([], { weekday: 'short' })} ${midnight.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
  assert.ok(item.tooltip.includes(`7d 10% (resets ${expected})`), item.tooltip)
  assert.notEqual(expected.split(' ')[0], monday.toLocaleDateString([], { weekday: 'short' }), 'rounds into the next day')
})
