// Subscription usage per token. setup-token tokens can't call the usage API
// (it needs user:profile), but every model response carries the unified
// rate-limit headers Claude Code itself reads. A 1-output-token Haiku request
// is the cheapest call that returns them, so each check spends a tiny amount
// of the account's usage.
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages'
import { proxiedFetch } from './proxy.mjs'

// Tried in order after the configured model (settings.mjs → probeModel) when a
// model is retired or unknown, so a model change upstream does not blank usage.
export const FALLBACK_MODELS = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001']
const TIMEOUT_MS = 20_000
// Subscription tokens are only accepted for Claude Code requests.
const SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude."

function readWindow(headers, name) {
  const utilization = Number.parseFloat(headers.get(`anthropic-ratelimit-unified-${name}-utilization`))
  const reset = Number.parseInt(headers.get(`anthropic-ratelimit-unified-${name}-reset`), 10)
  if (!Number.isFinite(utilization)) return null
  return {
    // 0–100, as Claude.ai shows it.
    percent: Math.round(utilization * 1000) / 10,
    resetsAt: Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : null,
    status: headers.get(`anthropic-ratelimit-unified-${name}-status`) ?? null
  }
}

// Windows other than the two every subscription has. The headers for setup-token
// requests have so far carried only 5h and 7d (model-scoped weekly limits such as
// Fable's come from /api/oauth/usage, which needs a full /login), but any
// `anthropic-ratelimit-unified-<name>-utilization` the API adds is picked up.
const KNOWN_WINDOWS = new Set(['5h', '7d', 'overage'])

export function windowLabel(name) {
  if (/fable/i.test(name)) return 'Fable'
  if (/opus/i.test(name)) return 'Opus'
  if (/sonnet/i.test(name)) return 'Sonnet'
  return name.replace(/[_-]+/g, ' ')
}

export function extraWindows(headers) {
  const out = []
  for (const [header] of headers) {
    const name = /^anthropic-ratelimit-unified-(.+)-utilization$/i.exec(header)?.[1]
    if (!name || KNOWN_WINDOWS.has(name.toLowerCase())) continue
    const window = readWindow(headers, name)
    if (window) out.push({ name, label: windowLabel(name), ...window })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Every anthropic-ratelimit-* header of a response (no secrets in them). */
export function rateLimitHeaders(headers) {
  const out = {}
  for (const [header, value] of headers) if (/^anthropic-ratelimit-/i.test(header)) out[header.toLowerCase()] = value
  return out
}

/**
 * `{ at, ok, fiveHour, sevenDay, extra, status, limitedBy, error? }`. `status` is
 * 'allowed' or 'rejected' (limit reached); `limitedBy` names the window that
 * decides (five_hour / seven_day).
 */
export async function fetchUsage(token, { model, proxy = null, raw = false } = {}) {
  const models = [...new Set([model, ...FALLBACK_MODELS].filter(Boolean))]
  let last
  for (const candidate of models) {
    last = await probe(token, candidate, proxy, raw)
    // Only a missing model is worth another try; anything else is the answer.
    if (last.ok || !last.modelMissing) break
  }
  const { modelMissing, ...result } = last
  return result
}

async function probe(token, model, proxy, raw) {
  const at = new Date().toISOString()
  let response
  try {
    response = await proxiedFetch(MESSAGES_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: 'hi' }]
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    }, proxy)
  } catch (error) {
    return { at, ok: false, error: `could not reach api.anthropic.com (${error?.message ?? error})` }
  }
  // Read the headers whatever the status: a rate-limited (429) answer still
  // reports how full each window is and when it resets.
  const headers = response.headers
  const usage = {
    at,
    ok: true,
    fiveHour: readWindow(headers, '5h'),
    sevenDay: readWindow(headers, '7d'),
    extra: extraWindows(headers),
    status: headers.get('anthropic-ratelimit-unified-status'),
    limitedBy: headers.get('anthropic-ratelimit-unified-representative-claim')
  }
  if (raw) usage.headers = { model, http: response.status, ...rateLimitHeaders(headers) }
  if (usage.fiveHour || usage.sevenDay) return usage
  let detail = ''
  try {
    detail = (await response.json())?.error?.message ?? ''
  } catch {
    // body is optional
  }
  const modelMissing = response.status === 404 || (response.status === 400 && /model/i.test(detail))
  return { at, ok: false, modelMissing, error: detail || `no usage data (HTTP ${response.status})` }
}
