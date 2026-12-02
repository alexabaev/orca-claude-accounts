// Shared account store used by both the Orca worker (main.mjs) and the CLI
// (bin/claude-accounts.mjs). Tokens live in the platform's secret store (see
// secrets.mjs) keyed by a stable account id; labels and dates live on disk. Switching writes the active
// token into the `env` block of ~/.claude/settings.json, which Claude Code
// applies to every new session.
import { randomBytes } from 'node:crypto'
import { cp, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { knownIdentities } from './identity.mjs'
import { HOME, PLATFORM, appConfigDir } from './platform.mjs'
import { createSecrets } from './secrets.mjs'
import { applyClaudeEnv, parseSettingsText } from './claude-env.mjs'
import { envFor, normalizeNoProxy, parseProxyUrl, redact, withPassword } from './proxy.mjs'
import { normalizeHost, parseRemoteHosts, syncHost } from './remote.mjs'
import { loadSettings, readRaw, setSetting, writeRawKey } from './settings.mjs'
import { fetchUsage } from './usage.mjs'
import { checkToken } from './validate.mjs'

export const TOKEN_ENV_KEY = 'CLAUDE_CODE_OAUTH_TOKEN'
// `claude setup-token` issues tokens valid for one year.
export const TOKEN_LIFETIME_DAYS = 365
export const EXPIRY_WARNING_DAYS = 14
export const LABEL_MAX_LENGTH = 80

const DAY_MS = 24 * 60 * 60 * 1000

// CLAUDE_ACCOUNTS_ROOT exists for tests only: overriding HOME instead would
// also hide the login Keychain from `security`.
const testRoot = () => process.env.CLAUDE_ACCOUNTS_ROOT || null
const home = () => testRoot() || HOME

const APP_NAME = 'orca-claude-accounts'

/** The plugin's own data folder (accounts.json, server state, file-based tokens). */
export function configDir() {
  if (testRoot()) return join(testRoot(), '.config', APP_NAME)
  return appConfigDir(APP_NAME)
}

// v0.11.0 put the folder under $XDG_CONFIG_HOME (or %APPDATA%) when set, which
// the Orca worker can't see. Bring such data back to the one shared location.
async function adoptMisplacedMetadata() {
  if (testRoot()) return
  const misplaced = [process.env.XDG_CONFIG_HOME, process.env.APPDATA]
    .filter(Boolean)
    .map((dir) => join(dir, APP_NAME))
    .filter((dir) => dir !== configDir())
  for (const dir of misplaced) {
    try {
      const text = await readFile(join(dir, 'accounts.json'), 'utf8')
      await mkdir(configDir(), { recursive: true })
      await writeFile(metadataPath(), text, { mode: 0o600, flag: 'wx' })
      // File-based tokens live next to it.
      await cp(join(dir, 'tokens'), join(configDir(), 'tokens'), { recursive: true, force: false }).catch(() => {})
      return true
    } catch {
      // nothing there, or already adopted
    }
  }
  return false
}
export const metadataPath = () => join(configDir(), 'accounts.json')
export const settingsPath = () => join(configDir(), 'config.json')
export const readSettings = () => loadSettings(settingsPath())
export const writeSetting = (key, value) => setSetting(settingsPath(), key, value)
// Claude Code keeps settings in ~/.claude on every platform.
export const claudeSettingsPath = () => join(home(), '.claude', 'settings.json')

const secrets = () => createSecrets(configDir())

export function normalizeLabel(label) {
  const clean = String(label ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
  if (!clean) throw new Error('label cannot be empty')
  if (clean.length > LABEL_MAX_LENGTH) throw new Error(`label is longer than ${LABEL_MAX_LENGTH} characters`)
  return clean
}

export function normalizeToken(token) {
  // Pasted tokens often carry stray whitespace or line breaks from the terminal.
  const clean = String(token ?? '').replace(/\s+/g, '')
  if (!/^sk-ant-oat\d+-[A-Za-z0-9_-]+$/.test(clean)) {
    throw new Error('that does not look like a `claude setup-token` token (expected sk-ant-oat01-…)')
  }
  return clean
}

// ---------- metadata ----------

export async function loadMetadata() {
  let parsed
  try {
    parsed = JSON.parse(await readFile(metadataPath(), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!(await adoptMisplacedMetadata())) return { active: null, accounts: [] }
    parsed = JSON.parse(await readFile(metadataPath(), 'utf8'))
  }
  const accounts = (Array.isArray(parsed.accounts) ? parsed.accounts : []).map((account) => ({
    // v0.1 entries had only `name`; it doubled as the Keychain key.
    id: account.id ?? account.name,
    label: account.label ?? account.name,
    addedAt: account.addedAt,
    tokenUpdatedAt: account.tokenUpdatedAt ?? account.addedAt,
    // { state: 'valid' | 'invalid' | 'unknown', message, at } from the last check.
    lastCheck: account.lastCheck ?? null,
    // Where the token is stored (secrets.mjs). v0.x entries predate the field and
    // were always in the macOS Keychain.
    secretBackend: account.secretBackend ?? (PLATFORM === 'darwin' ? 'macos-keychain' : undefined),
    // From the last successful check: which Claude account the token belongs to.
    orgId: account.orgId ?? null,
    email: account.email ?? null,
    // Last usage reading (see lib/usage.mjs); percentages and reset times only.
    usage: account.usage ?? null,
    // Proxy override (see "proxy" below): absent = use the global proxy.
    proxy: account.proxy ?? null
  }))
  return {
    active: typeof parsed.active === 'string' ? parsed.active : null,
    // Turned off: the plugin keeps its accounts but writes nothing into any
    // settings.json (no token, no proxy) until an account or the default login
    // is chosen again.
    off: parsed.off === true,
    accounts
  }
}

async function saveMetadata(meta) {
  await atomicWriteJson(metadataPath(), meta, 0o600)
}

export function daysLeft(account, now = Date.now()) {
  const expiresAt = Date.parse(account.tokenUpdatedAt) + TOKEN_LIFETIME_DAYS * DAY_MS
  return Math.floor((expiresAt - now) / DAY_MS)
}

/** Resolve an account by id, slot number ("2") or label (case-insensitive). */
export function findAccount(meta, ref) {
  const text = String(ref ?? '').trim()
  if (/^\d+$/.test(text)) {
    const account = meta.accounts[Number(text) - 1]
    if (!account) throw new Error(`no account in slot ${text} (${meta.accounts.length} configured)`)
    return account
  }
  const byId = meta.accounts.find((account) => account.id === text)
  if (byId) return byId
  const matches = meta.accounts.filter((account) => account.label.toLowerCase() === text.toLowerCase())
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) throw new Error(`several accounts are labeled "${text}"; use the slot number`)
  throw new Error(`unknown account "${text}"`)
}

// ---------- token storage ----------

async function tokenGet(account) {
  try {
    return await secrets().get(account.id, account.secretBackend)
  } catch {
    throw new Error(`no stored token for "${account.label}"; update its token`)
  }
}

/** The stored token of one account, for `claude-accounts run` (never logged or shown). */
export async function tokenFor(ref) {
  const account = findAccount(await loadMetadata(), ref)
  return { account, token: await tokenGet(account), proxy: await resolveProxy(account) }
}

// ---------- claude settings.json ----------

async function readClaudeSettings() {
  let text
  try {
    text = await readFile(claudeSettingsPath(), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  // Never rewrite a file we could not parse: that would drop the user's settings.
  return parseSettingsText(text, claudeSettingsPath())
}

// Proxy variables the plugin set in settings.json, with what was there before
// (null = absent), so turning the proxy off restores the user's own values.
const envBackupPath = () => join(configDir(), 'env-backup.json')

export async function readEnvBackup() {
  try {
    const parsed = JSON.parse(await readFile(envBackupPath(), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Writes the token (or removes it, for null) and the proxy variables into
 * ~/.claude/settings.json → env. Proxy keys the plugin does not set are put
 * back to what the user had before the plugin first set them.
 */
async function writeClaudeToken(token, proxyEnv = {}, label = null) {
  const current = await readClaudeSettings()
  const backup = await readEnvBackup()
  const next = applyClaudeEnv(current, token, proxyEnv, backup)
  if (JSON.stringify(next.backup) !== JSON.stringify(backup)) await atomicWriteJson(envBackupPath(), next.backup, 0o600)
  await atomicWriteJson(claudeSettingsPath(), next.settings, 0o600)
  // SSH workspaces run Claude Code elsewhere: bring every remote host along.
  return syncRemotes(token, proxyEnv, null, label)
}

// ---------- remote hosts (SSH workspaces) ----------
//
// config.json → remoteHosts: [{ host, proxy }]. Per host, the user's own proxy
// values (remote-env-backup.json) and the last sync result (remote-status.json).

const remoteBackupPath = () => join(configDir(), 'remote-env-backup.json')
const remoteStatusPath = () => join(configDir(), 'remote-status.json')

async function readJsonFile(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export async function readRemoteHosts() {
  return parseRemoteHosts((await readRaw(settingsPath())).remoteHosts)
}

export async function readRemoteStatus() {
  return readJsonFile(remoteStatusPath())
}

// Status and backup files are shared by all hosts; one writer at a time.
let remoteFilesQueue = Promise.resolve()
function updateRemoteFile(path, host, value) {
  const run = remoteFilesQueue.then(async () => {
    const all = await readJsonFile(path)
    if (value === undefined) delete all[host]
    else all[host] = value
    await atomicWriteJson(path, all, 0o600)
  })
  remoteFilesQueue = run.catch(() => {})
  return run
}

/**
 * Writes `token` and `proxyEnv` to every remote host (all at once). A host that
 * fails does not stop the others or the local switch; its status says why.
 */
async function syncRemotes(token, proxyEnv, only = null, label = null) {
  const hosts = (await readRemoteHosts()).filter((entry) => !only || entry.host === only)
  if (!hosts.length) return []
  return Promise.all(
    hosts.map(async (entry) => {
      const at = new Date().toISOString()
      let status
      try {
        await syncHost(entry, token, proxyEnv, {
          load: async () => (await readJsonFile(remoteBackupPath()))[entry.host] ?? {},
          save: (backup) => updateRemoteFile(remoteBackupPath(), entry.host, Object.keys(backup).length ? backup : undefined)
        })
        status = { ok: true, at, account: token ? (label ?? 'token') : null, proxy: entry.proxy && Object.keys(proxyEnv).length > 0 }
      } catch (error) {
        status = { ok: false, at, error: String(error?.message ?? error).slice(0, 300) }
      }
      await updateRemoteFile(remoteStatusPath(), entry.host, status)
      return { host: entry.host, ...status }
    })
  )
}

/** Re-sends the current account (and proxy) to all hosts, or one. */
export async function syncRemoteHosts(host = null) {
  const meta = await loadMetadata()
  if (meta.off) return syncRemotes(null, {}, host ? normalizeHost(host) : null, null)
  const account = meta.accounts.find((entry) => entry.id === meta.active) ?? null
  const token = account ? await tokenGet(account) : null
  return syncRemotes(token, envFor(await resolveProxy(account)), host ? normalizeHost(host) : null, account?.label ?? null)
}

async function saveRemoteHosts(list) {
  await writeRawKey(settingsPath(), 'remoteHosts', list.length ? list : null)
}

/** Adds a host (or changes its proxy setting) and syncs it right away. */
export async function addRemoteHost(host, { proxy = true } = {}) {
  host = normalizeHost(host)
  const list = await readRemoteHosts()
  const existing = list.find((entry) => entry.host === host)
  if (existing) existing.proxy = proxy
  else list.push({ host, proxy })
  await saveRemoteHosts(list)
  const [result] = await syncRemoteHosts(host)
  return result
}

/**
 * Removes a host. With `cleanup` (default) the plugin first takes its token and
 * proxy out of that host's settings.json, restoring the user's own proxy values.
 */
export async function removeRemoteHost(host, { cleanup = true } = {}) {
  host = normalizeHost(host)
  const list = await readRemoteHosts()
  const entry = list.find((item) => item.host === host)
  if (!entry) throw new Error(`no remote host "${host}"`)
  let cleaned = null
  if (cleanup) {
    try {
      await syncHost(entry, null, {}, {
        load: async () => (await readJsonFile(remoteBackupPath()))[host] ?? {},
        save: () => Promise.resolve()
      })
      cleaned = true
    } catch (error) {
      cleaned = String(error?.message ?? error)
    }
  }
  await saveRemoteHosts(list.filter((item) => item.host !== host))
  await updateRemoteFile(remoteBackupPath(), host, undefined)
  await updateRemoteFile(remoteStatusPath(), host, undefined)
  return { host, cleaned }
}

/** Rewrites settings.json for whatever is active now (after a proxy change). */
async function reapplyActive() {
  const meta = await loadMetadata()
  if (meta.off) return writeClaudeToken(null, {})
  const account = meta.accounts.find((entry) => entry.id === meta.active) ?? null
  const token = account ? await tokenGet(account) : null
  await writeClaudeToken(token, envFor(await resolveProxy(account)), account?.label ?? null)
}

/** Token currently written into settings.json, or null. */
export async function readActiveToken() {
  const settings = await readClaudeSettings()
  return settings.env?.[TOKEN_ENV_KEY] ?? null
}

// ---------- operations ----------

// Tests run with fake tokens; they set this to skip the network check.
const skipCheck = () => process.env.CLAUDE_ACCOUNTS_SKIP_CHECK === '1'

/**
 * Checks a token before it is stored: a rejected token is never saved. When the
 * check can't run (offline) the token is saved and the result says 'unknown'.
 */
async function vetToken(token, meta, exceptId = null, proxy = null) {
  const others = meta.accounts.filter((other) => other.id !== exceptId)
  const stored = await Promise.all(others.map((other) => tokenGet(other).catch(() => null)))
  const duplicate = others[stored.indexOf(token)]
  if (duplicate) throw new Error(`this token is already saved as "${duplicate.label}"`)
  if (skipCheck()) return { state: 'unknown', message: 'check skipped', at: new Date().toISOString() }
  const result = await checkToken(token, { proxy })
  if (result.state === 'invalid') throw new Error(`token rejected by Anthropic: ${result.message}`)
  // Same organization is NOT proof of the same account: every member of a
  // Team/Enterprise plan shares one. Report it, don't refuse it.
  const sameOrg = result.orgId && meta.accounts.find((other) => other.id !== exceptId && other.orgId === result.orgId)
  return sameOrg ? { ...result, sameOrgAs: sameOrg.label } : result
}

/** Records who the token belongs to, from a check result. */
async function applyIdentity(account, check, identities) {
  if (!check?.orgId) return
  account.orgId = check.orgId
  account.email = (identities ?? (await knownIdentities())).get(check.orgId) ?? account.email ?? null
}

/** Human note for a check that shares its organization with another account. */
export function sameOrgNote(account) {
  const other = account.lastCheck?.sameOrgAs
  if (!other) return null
  return `same organization as "${other}" — expected on a Team/Enterprise plan; otherwise the token may have been created while signed in to "${other}"`
}

export async function addAccount(label, token) {
  label = normalizeLabel(label)
  token = normalizeToken(token)
  const meta = await loadMetadata()
  // A new account has no override yet, so the global proxy applies.
  const lastCheck = await vetToken(token, meta, null, await resolveProxy(null))
  const id = `acct-${randomBytes(4).toString('hex')}`
  const secretBackend = await secrets().set(id, label, token)
  const now = new Date().toISOString()
  const account = { id, label, addedAt: now, tokenUpdatedAt: now, lastCheck, secretBackend }
  await applyIdentity(account, lastCheck)
  meta.accounts.push(account)
  await saveMetadata(meta)
  return account
}

export async function updateToken(ref, token) {
  token = normalizeToken(token)
  const meta = await loadMetadata()
  const account = findAccount(meta, ref)
  account.lastCheck = await vetToken(token, meta, account.id, await resolveProxy(account))
  await applyIdentity(account, account.lastCheck)
  // Store with today's preferred backend, not the recorded one, so a token that
  // fell back to a plain file moves into a keyring once one is available.
  const previous = account.secretBackend
  account.secretBackend = await secrets().set(account.id, account.label, token)
  if (previous && previous !== account.secretBackend) {
    // Don't leave the old token behind in the store it moved out of.
    await secrets().delete(account.id, previous).catch(() => {})
  }
  account.tokenUpdatedAt = new Date().toISOString()
  await saveMetadata(meta)
  // The active account's token must also reach the file Claude Code reads.
  if (meta.active === account.id) await writeClaudeToken(token, envFor(await resolveProxy(account)), account.label)
  return account
}

export async function renameAccount(ref, label) {
  label = normalizeLabel(label)
  const meta = await loadMetadata()
  const account = findAccount(meta, ref)
  account.label = label
  await saveMetadata(meta)
  return account
}

export async function useAccount(ref) {
  const meta = await loadMetadata()
  const account = findAccount(meta, ref)
  await writeClaudeToken(await tokenGet(account), envFor(await resolveProxy(account)), account.label)
  meta.active = account.id
  meta.off = false
  await saveMetadata(meta)
  return account
}

/** Re-checks stored tokens (one account, or all when `ref` is omitted). */
export async function checkAccounts(ref) {
  const meta = await loadMetadata()
  const targets = ref === undefined ? meta.accounts : [findAccount(meta, ref)]
  const identities = await knownIdentities()
  for (const account of targets) {
    const token = await tokenGet(account).catch(() => null)
    account.lastCheck = token
      ? await checkToken(token, { proxy: await resolveProxy(account) })
      : { state: 'invalid', message: 'no stored token', at: new Date().toISOString() }
    await applyIdentity(account, account.lastCheck, identities)
  }
  await saveMetadata(meta)
  return targets
}

/**
 * Reads usage for one account, or all when `ref` is omitted (one tiny request each).
 * The requests run outside any write, then the readings are merged into a fresh
 * copy of the metadata by account id, so an account added, renamed or removed by
 * another process meanwhile is never undone by a slow probe.
 */
export async function refreshUsage(ref, { raw = false } = {}) {
  const before = await loadMetadata()
  const targets = ref === undefined ? before.accounts : [findAccount(before, ref)]
  const { probeModel } = await readSettings()
  const readings = new Map(
    await Promise.all(
      targets.map(async (account) => {
        const token = await tokenGet(account).catch(() => null)
        const usage = token
          ? await fetchUsage(token, { model: probeModel, proxy: await resolveProxy(account), raw })
          : { at: new Date().toISOString(), ok: false, error: 'no stored token' }
        return [account.id, usage]
      })
    )
  )
  const meta = await loadMetadata()
  for (const account of meta.accounts) {
    if (!readings.has(account.id)) continue
    const { headers, ...usage } = readings.get(account.id)
    account.usage = usage
  }
  await saveMetadata(meta)
  // The diagnostics (raw headers) go back to the caller only, never to disk.
  return meta.accounts
    .filter((account) => readings.has(account.id))
    .map((account) => (raw ? { ...account, usage: readings.get(account.id) } : account))
}

/** Oldest usage reading among the accounts, as epoch ms (0 when any is missing). */
export function oldestUsageAt(meta) {
  if (!meta.accounts.length) return Date.now()
  return Math.min(...meta.accounts.map((account) => Date.parse(account.usage?.at ?? '') || 0))
}

export async function useNext() {
  const meta = await loadMetadata()
  if (!meta.accounts.length) throw new Error('no accounts yet; add one first')
  const index = meta.accounts.findIndex((account) => account.id === meta.active)
  return useAccount(meta.accounts[(index + 1) % meta.accounts.length].id)
}

/** Remove the token from settings.json so Claude Code falls back to /login. */
export async function useNone() {
  // The default login still goes through the global proxy, if one is set.
  await writeClaudeToken(null, envFor(await resolveProxy(null)))
  const meta = await loadMetadata()
  meta.active = null
  meta.off = false
  await saveMetadata(meta)
}

/**
 * Turns the plugin off: takes its token and proxy out of settings.json here and
 * on every remote host, puts the user's own proxy values back, and applies
 * nothing until an account or the default login is chosen again. Accounts,
 * tokens and settings are kept. Returns the remote results.
 */
export async function turnOff() {
  const meta = await loadMetadata()
  meta.active = null
  meta.off = true
  // Saved first: a sync that runs meanwhile (worker start, retry) then also
  // writes "nothing" instead of putting the token back.
  await saveMetadata(meta)
  return writeClaudeToken(null, {})
}

export async function removeAccount(ref) {
  const account = findAccount(await loadMetadata(), ref)
  if ((await loadMetadata()).active === account.id) await useNone()
  await secrets().delete(account.id, account.secretBackend)
  await deleteProxySecrets(`proxy-${account.id}`, account.proxy)
  const meta = await loadMetadata()
  meta.accounts = meta.accounts.filter((entry) => entry.id !== account.id)
  await saveMetadata(meta)
  return account
}

/**
 * Snapshot for display. `drift` is true when settings.json holds a token that
 * is not the active account's (edited by hand, or another tool changed it).
 */
export async function status() {
  const meta = await loadMetadata()
  const settingsToken = await readActiveToken()
  const activeAccount = meta.accounts.find((account) => account.id === meta.active) ?? null
  const expected = activeAccount ? await tokenGet(activeAccount).catch(() => null) : null
  const globalProxy = await readGlobalProxy()
  const remoteStatus = await readRemoteStatus()
  const remotes = (await readRemoteHosts()).map((entry) => ({ ...entry, status: remoteStatus[entry.host] ?? null }))
  return {
    off: meta.off,
    globalProxy,
    remotes,
    active: activeAccount,
    drift: expected !== settingsToken,
    accounts: meta.accounts.map((account, index) => ({
      ...account,
      slot: index + 1,
      daysLeft: daysLeft(account),
      active: account.id === meta.active,
      proxySource: proxySource(account, globalProxy)
    }))
  }
}

export function expiryNote(account) {
  const left = daysLeft(account)
  if (left < 0) return `token EXPIRED ${-left}d ago`
  if (left <= EXPIRY_WARNING_DAYS) return `token expires in ${left}d`
  return `${left}d left`
}

/** One-line text row for the CLI and notifications; ● marks the account in use. */
export function accountRow(account) {
  const marker = account.active ? '●' : '○'
  const usage = account.usage?.ok
    ? `   5h ${account.usage.fiveHour?.percent ?? '?'}% · 7d ${account.usage.sevenDay?.percent ?? '?'}%`
    : ''
  return `${marker}  ${account.slot}. ${account.label}   (${expiryNote(account)})${usage}${account.active ? '   ← in use' : ''}`
}

export function describeAccount(account) {
  const left = daysLeft(account)
  return left <= EXPIRY_WARNING_DAYS ? `${account.label} (${expiryNote(account)})` : account.label
}

// ---------- proxy ----------
//
// Stored shape (global in config.json → proxy, per account in accounts.json →
// accounts[].proxy):
//   { mode: 'custom' | 'off', https, http, noProxy, secrets: { https, http } }
// `https` / `http` are URLs without passwords; `secrets` records which secret
// store holds each password (id `<owner>-https` / `<owner>-http`, owner being
// `proxy-global` or `proxy-<account id>`). The global proxy is always 'custom';
// an account without `proxy` inherits it.

const PROXY_KINDS = ['https', 'http']

export async function readGlobalProxy() {
  const raw = (await readRaw(settingsPath())).proxy
  return raw && typeof raw === 'object' && (raw.https || raw.http) ? raw : null
}

async function deleteProxySecrets(owner, stored) {
  for (const kind of PROXY_KINDS) {
    if (stored?.secrets?.[kind]) await secrets().delete(`${owner}-${kind}`, stored.secrets[kind]).catch(() => {})
  }
}

async function materialize(owner, stored) {
  if (!stored || stored.mode === 'off' || (!stored.https && !stored.http)) return null
  const out = { noProxy: stored.noProxy ?? '' }
  for (const kind of PROXY_KINDS) {
    if (!stored[kind]) continue
    const backend = stored.secrets?.[kind]
    const password = backend ? await secrets().get(`${owner}-${kind}`, backend).catch(() => null) : null
    if (backend && password === null) throw new Error(`the ${kind} proxy password is missing; set the proxy again`)
    out[kind] = withPassword(stored[kind], password)
  }
  return out
}

/**
 * The proxy an account uses, URLs with passwords: its own, none ('off'), or the
 * global one. `null` account = the default /login session (global proxy).
 */
export async function resolveProxy(account) {
  if (account?.proxy) return materialize(`proxy-${account.id}`, account.proxy)
  return materialize('proxy-global', await readGlobalProxy())
}

/**
 * Sets a proxy for `ref` ('global', or an account's slot/label/id).
 * `input`: { https, http, noProxy, passwords: { https, http } }. A password in a
 * URL works too; either way it is moved to the secret store.
 */
export async function setProxy(ref, input) {
  const owner = ref === 'global' ? 'proxy-global' : null
  const meta = await loadMetadata()
  const account = owner ? null : findAccount(meta, ref)
  const ownerId = owner ?? `proxy-${account.id}`
  const previous = owner ? await readGlobalProxy() : account.proxy
  const next = { mode: 'custom', noProxy: normalizeNoProxy(input.noProxy), secrets: {} }
  const label = owner ? 'proxy (global)' : `proxy (${account.label})`
  for (const kind of PROXY_KINDS) {
    if (!input[kind]) continue
    const { url, password: inUrl } = parseProxyUrl(input[kind])
    const given = inUrl ?? input.passwords?.[kind]
    const password = given || null
    if (password && !new URL(url).username) throw new Error(`the ${kind} proxy has a password but no user name`)
    next[kind] = url
    if (password) {
      next.secrets[kind] = await secrets().set(`${ownerId}-${kind}`, `${label} ${kind}`, password)
    } else if (given === undefined && previous?.[kind] === url && previous?.secrets?.[kind] && new URL(url).username) {
      // Same URL, no new password: keep the saved one (the UI never sees it).
      next.secrets[kind] = previous.secrets[kind]
    }
  }
  if (!next.https && !next.http) throw new Error('give an https and/or http proxy URL')
  // One password field covers both proxies: a proxy with the same user name and
  // no password of its own gets the other one's (new or kept).
  for (const [kind, other] of [['http', 'https'], ['https', 'http']]) {
    if (!next[kind] || next.secrets[kind] || !next.secrets[other] || !next[other]) continue
    const name = new URL(next[kind]).username
    if (!name || name !== new URL(next[other]).username) continue
    const password = await secrets().get(`${ownerId}-${other}`, next.secrets[other]).catch(() => null)
    if (password) next.secrets[kind] = await secrets().set(`${ownerId}-${kind}`, `${label} ${kind}`, password)
  }
  // Drop passwords that the new setting no longer uses.
  for (const kind of PROXY_KINDS) {
    if (previous?.secrets?.[kind] && !next.secrets[kind]) {
      await secrets().delete(`${ownerId}-${kind}`, previous.secrets[kind]).catch(() => {})
    }
  }
  if (owner) {
    await writeRawKey(settingsPath(), 'proxy', next)
  } else {
    const fresh = await loadMetadata()
    const target = fresh.accounts.find((entry) => entry.id === account.id)
    if (!target) throw new Error(`account "${account.label}" was removed meanwhile`)
    target.proxy = next
    await saveMetadata(fresh)
  }
  await reapplyActive()
  return describeProxySetting(next)
}

/**
 * 'global' + 'off' removes the global proxy. For an account: 'off' = direct
 * connection even when a global proxy exists, 'inherit' = back to the global one.
 */
export async function setProxyMode(ref, mode) {
  if (ref === 'global') {
    if (mode !== 'off') throw new Error('the global proxy can only be set or turned off')
    await deleteProxySecrets('proxy-global', await readGlobalProxy())
    await writeRawKey(settingsPath(), 'proxy', null)
  } else {
    if (mode !== 'off' && mode !== 'inherit') throw new Error(`unknown proxy mode "${mode}"`)
    const meta = await loadMetadata()
    const account = findAccount(meta, ref)
    await deleteProxySecrets(`proxy-${account.id}`, account.proxy)
    account.proxy = mode === 'off' ? { mode: 'off' } : null
    await saveMetadata(meta)
  }
  await reapplyActive()
}

/** Password-free view of a stored setting for the UIs. */
export function proxyView(stored) {
  if (!stored) return null
  if (stored.mode === 'off') return { mode: 'off', text: describeProxySetting(stored) }
  return {
    mode: 'custom',
    https: stored.https ?? null,
    http: stored.http ?? null,
    noProxy: stored.noProxy ?? '',
    hasPassword: { https: Boolean(stored.secrets?.https), http: Boolean(stored.secrets?.http) },
    text: describeProxySetting(stored)
  }
}

/** Where an account's proxy comes from: 'own', 'off', 'global' or 'none'. */
export function proxySource(account, globalProxy) {
  if (account.proxy) return account.proxy.mode === 'off' ? 'off' : 'own'
  return globalProxy ? 'global' : 'none'
}

/** One-line, password-free description of a stored proxy setting. */
export function describeProxySetting(stored) {
  if (!stored) return 'none'
  if (stored.mode === 'off') return 'off (the plugin sets no proxy)'
  const parts = []
  if (stored.https) parts.push(`https → ${redact(stored.https, Boolean(stored.secrets?.https))}`)
  if (stored.http) parts.push(`http → ${redact(stored.http, Boolean(stored.secrets?.http))}`)
  if (stored.noProxy) parts.push(`except ${stored.noProxy}`)
  return parts.join(' · ')
}

/** What each account (and the default login) uses, for display. */
export async function proxyOverview() {
  const global = await readGlobalProxy()
  const meta = await loadMetadata()
  return {
    global: describeProxySetting(global),
    accounts: meta.accounts.map((account, index) => ({
      slot: index + 1,
      label: account.label,
      active: account.id === meta.active,
      source: proxySource(account, global),
      proxy: describeProxySetting(account.proxy ?? global)
    }))
  }
}

// ---------- fs helpers ----------

async function atomicWriteJson(path, value, mode) {
  // Follow symlinks (dotfile managers) so the rename replaces the real file,
  // not the link.
  path = await realpath(path).catch(() => path)
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  await rename(temp, path)
}
