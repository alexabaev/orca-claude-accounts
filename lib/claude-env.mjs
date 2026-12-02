// The one place that decides what Claude Code's settings.json → env should hold:
// the token (or none) and the proxy variables, with the user's own proxy values
// saved the first time the plugin overrides them and restored when it stops.
// Used for the local ~/.claude/settings.json and for remote hosts alike.
import { PROXY_ENV_KEYS } from './proxy.mjs'

export const TOKEN_ENV_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'

/**
 * Returns `{ settings, backup }` — new objects; the inputs are not modified.
 * `token` null removes the token; `proxyEnv` lists the proxy keys to set.
 */
export function applyClaudeEnv(settings, token, proxyEnv = {}, backup = {}) {
  const nextSettings = { ...(settings ?? {}) }
  const env = { ...(nextSettings.env ?? {}) }
  const nextBackup = { ...(backup ?? {}) }
  if (token) env[TOKEN_ENV_KEY] = token
  else delete env[TOKEN_ENV_KEY]
  for (const key of PROXY_ENV_KEYS) {
    if (key in proxyEnv) {
      if (!(key in nextBackup)) nextBackup[key] = env[key] ?? null
      env[key] = proxyEnv[key]
    } else if (key in nextBackup) {
      if (nextBackup[key] === null) delete env[key]
      else env[key] = nextBackup[key]
      delete nextBackup[key]
    }
  }
  if (Object.keys(env).length) nextSettings.env = env
  else delete nextSettings.env
  return { settings: nextSettings, backup: nextBackup }
}

/** Parses settings.json text; never guesses at a file it cannot read. */
export function parseSettingsText(text, where) {
  if (!text || !text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // fall through
  }
  throw new Error(`${where} is not valid JSON; fix it before switching accounts`)
}
