// Turns the store's status() into what the sidebar panel may see: labels, dates,
// expiry and usage. Never a token, an email or an organization id.
import { EXPIRY_WARNING_DAYS } from './store.mjs'

function expiryOf(daysLeft) {
  if (daysLeft < 0) return 'expired'
  return daysLeft <= EXPIRY_WARNING_DAYS ? 'soon' : 'ok'
}

// Every snapshot carries a number that only grows, so a panel can drop a reply or
// push that arrives after a newer one. It starts at the clock so that it also
// grows across worker restarts.
let lastSeq = 0

function nextSeq() {
  lastSeq = Math.max(lastSeq + 1, Date.now())
  return lastSeq
}

// Host and port of the proxy an account uses, without user name or password: the
// panel can run on a remote client.
function proxyHost(stored) {
  const url = stored?.https || stored?.http
  if (!url) return null
  try {
    return new URL(url).host
  } catch {
    return null
  }
}

function panelProxy(account, globalProxy) {
  const source = account.proxySource ?? 'none'
  const stored = source === 'own' ? account.proxy : source === 'global' ? globalProxy : null
  return { source, host: proxyHost(stored) }
}

export function toPanelSnapshot(status, seq) {
  return {
    seq,
    generatedAt: new Date().toISOString(),
    drift: Boolean(status.drift),
    off: Boolean(status.off),
    globalProxyHost: proxyHost(status.globalProxy),
    // SSH workspaces the account is copied to: name and last result only.
    remotes: (status.remotes ?? []).map((entry) => ({
      host: entry.host,
      ok: entry.status ? Boolean(entry.status.ok) : null,
      at: entry.status?.at ?? null
    })),
    accounts: status.accounts.map((account) => ({
      // The id is stable across removals; a slot number is not.
      id: account.id,
      slot: account.slot,
      label: account.label,
      active: Boolean(account.active),
      tokenUpdatedAt: account.tokenUpdatedAt,
      daysLeft: account.daysLeft,
      expiry: expiryOf(account.daysLeft),
      checkState: account.lastCheck?.state ?? null,
      proxy: panelProxy(account, status.globalProxy),
      usage: account.usage?.ok
        ? {
            at: account.usage.at,
            fiveHour: account.usage.fiveHour ?? null,
            sevenDay: account.usage.sevenDay ?? null,
            extra: Array.isArray(account.usage.extra) ? account.usage.extra : [],
            status: account.usage.status ?? null
          }
        : null,
      // The last reading failed: what went wrong (no tokens or passwords in these
      // messages; a proxy appears as host:port only).
      usageError: account.usage && !account.usage.ok ? { at: account.usage.at, error: String(account.usage.error ?? '') } : null
    }))
  }
}

export async function readSnapshot(store) {
  // Numbered before the read starts: a read that starts later gets a higher number.
  const seq = nextSeq()
  return toPanelSnapshot(await store.status(), seq)
}
