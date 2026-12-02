// What the Orca status bar item shows for a snapshot (see contributes.statusBarItems).
const MAX_LABEL = 24
// From this share of a window on, the item turns amber (the manager page uses the same line).
export const USAGE_WARNING_PERCENT = 80

export const STATUS_BAR_ID = 'account'

const TONE_RANK = { neutral: 0, warning: 1, danger: 2 }
const worse = (a, b) => (TONE_RANK[b] > TONE_RANK[a] ? b : a)

const pct = (window) => `${Math.round(window.percent)}%`

function resetText(iso, now) {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((Date.parse(iso) - now) / 60_000))
  if (minutes < 60) return ` (resets in ${minutes}m)`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return ` (resets in ${hours}h ${minutes % 60}m)`
  // Weekday and time, like Claude.ai, rounded to the minute.
  const when = new Date(Math.round(Date.parse(iso) / 60_000) * 60_000)
  const day = when.toLocaleDateString([], { weekday: 'short' })
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return ` (resets ${day} ${time})`
}

function ageText(iso, now) {
  const minutes = Math.round((now - Date.parse(iso)) / 60_000)
  if (!Number.isFinite(minutes)) return ''
  if (minutes < 1) return 'checked just now'
  if (minutes < 60) return `checked ${minutes}m ago`
  return `checked ${Math.round(minutes / 60)}h ago`
}

/** Status bar pieces for the active account's last usage reading, or null without one. */
export function usageSummary(usage, now = Date.now()) {
  const extra = (usage?.extra ?? []).map((window) => [window.label, window])
  if (!usage || (!usage.fiveHour && !usage.sevenDay && !extra.length)) return null
  let tone = 'neutral'
  const tooltip = []
  const windows = [['5h', usage.fiveHour], ['7d', usage.sevenDay], ...extra]
  for (const [name, window] of windows) {
    if (!window) continue
    if (window.percent >= USAGE_WARNING_PERCENT) tone = worse(tone, 'warning')
    tooltip.push(`${name} ${pct(window)}${resetText(window.resetsAt, now)}`)
  }
  if (usage.status === 'rejected') tone = 'danger'
  // Both windows, always: the 5-hour one runs out first, the 7-day one lasts.
  let text = windows
    .filter(([, window]) => window)
    .map(([name, window]) => `${name} ${pct(window)}`)
    .join(' · ')
  if (usage.status === 'rejected') text += ' ⛔'
  const age = usage.at ? ageText(usage.at, now) : ''
  return { text, tone, tooltip: tooltip.join(' · ') + (age ? ` — ${age}` : '') }
}

/** Adds a warning about remote hosts whose last sync failed. */
function withRemotes(item, snapshot) {
  const failed = (snapshot.remotes ?? []).filter((entry) => entry.ok === false)
  if (!failed.length) return item
  return {
    ...item,
    text: `${item.text} · ⚠ ${failed.length === 1 ? failed[0].host : `${failed.length} hosts`}`,
    tone: worse(item.tone, 'warning'),
    tooltip: `${item.tooltip} — not synced to ${failed.map((entry) => entry.host).join(', ')} (Manage accounts → Remote hosts)`
  }
}

export function statusBarFor(snapshot, now = Date.now()) {
  return withRemotes(statusBarItem(snapshot, now), snapshot)
}

function statusBarItem(snapshot, now) {
  const active = snapshot.accounts.find((account) => account.active)
  if (!active && snapshot.off) {
    return {
      id: STATUS_BAR_ID,
      text: 'Claude: off',
      tone: 'neutral',
      tooltip: 'Claude Accounts is off: no token or proxy from the plugin; Claude Code uses its own settings and /login'
    }
  }
  if (!active) {
    return { id: STATUS_BAR_ID, text: 'Claude: default login', tone: 'neutral', tooltip: 'No Claude token in use' }
  }
  const label = active.label.length > MAX_LABEL ? `${active.label.slice(0, MAX_LABEL - 1)}…` : active.label
  let tone = 'neutral'
  let note = `${active.daysLeft}d left on this token`
  if (active.expiry === 'expired') {
    tone = 'danger'
    note = `token expired ${-active.daysLeft}d ago`
  } else if (active.expiry === 'soon') {
    tone = 'warning'
    note = `token expires in ${active.daysLeft}d`
  } else if (snapshot.drift) {
    tone = 'warning'
    note = 'settings.json holds a different token'
  }
  const usage = usageSummary(active.usage, now)
  if (!usage && active.usageError) {
    const age = active.usageError.at ? ageText(active.usageError.at, now) : ''
    return {
      id: STATUS_BAR_ID,
      text: `Claude: ${label} · usage ?`,
      tone: worse(tone, 'warning'),
      tooltip: `${active.label} — usage check failed${age ? ` (${age.replace('checked ', '')})` : ''}: ${active.usageError.error.slice(0, 200)} — ${note}`
    }
  }
  if (!usage) {
    return { id: STATUS_BAR_ID, text: `Claude: ${label}`, tone, tooltip: `${active.label} — ${note}` }
  }
  return {
    id: STATUS_BAR_ID,
    text: `Claude: ${label} · ${usage.text}`,
    tone: worse(tone, usage.tone),
    tooltip: `${active.label} — ${usage.tooltip} — ${note}`
  }
}
