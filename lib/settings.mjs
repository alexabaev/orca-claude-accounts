// Plugin settings in <data folder>/config.json, shared by the worker and the CLI:
//
//   usagePollMinutes  how often the worker re-reads usage while Orca runs
//                     (0 turns it off; the manager page still refreshes while open)
//   probeModel        model of the 1-token request that reads usage headers
//
// Missing or broken values fall back to the defaults, so a bad edit never stops
// the plugin. Environment variables win over the file (handy for one-off tests).
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const DEFAULTS = Object.freeze({
  usagePollMinutes: 10,
  probeModel: 'claude-haiku-4-5'
})

// Polling faster than this would only spend usage: the headers barely move.
export const MIN_POLL_MINUTES = 5

const ENV = {
  usagePollMinutes: 'CLAUDE_ACCOUNTS_POLL_MINUTES',
  probeModel: 'CLAUDE_ACCOUNTS_PROBE_MODEL'
}

function clean(key, value) {
  if (value === undefined || value === null || value === '') return undefined
  if (key === 'usagePollMinutes') {
    const minutes = Number(value)
    if (!Number.isFinite(minutes) || minutes < 0) return undefined
    return minutes === 0 ? 0 : Math.max(MIN_POLL_MINUTES, Math.round(minutes))
  }
  if (key === 'probeModel') {
    const model = String(value).trim()
    return /^[A-Za-z0-9._:-]{1,100}$/.test(model) ? model : undefined
  }
  return undefined
}

export function parseSettings(raw = {}, env = process.env) {
  const out = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const fromFile = clean(key, raw?.[key])
    if (fromFile !== undefined) out[key] = fromFile
    const fromEnv = clean(key, env[ENV[key]])
    if (fromEnv !== undefined) out[key] = fromEnv
  }
  return out
}

export async function readRaw(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export async function loadSettings(path) {
  return parseSettings(await readRaw(path))
}

/** Replaces one raw top-level key (used for the proxy block, validated by its owner). */
export async function writeRawKey(path, key, value) {
  const raw = await readRaw(path)
  if (value === undefined || value === null) delete raw[key]
  else raw[key] = value
  await writeRawFile(path, raw)
}

async function writeRawFile(path, raw) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, path)
}

/** Sets one key (validated) and returns the effective settings. */
export async function setSetting(path, key, value) {
  if (!(key in DEFAULTS)) throw new Error(`unknown setting "${key}" (known: ${Object.keys(DEFAULTS).join(', ')})`)
  const raw = await readRaw(path)
  if (value === undefined || value === null || value === '' || value === 'default') {
    delete raw[key]
  } else {
    const cleaned = clean(key, value)
    if (cleaned === undefined) throw new Error(`invalid value for ${key}: ${value}`)
    raw[key] = cleaned
  }
  await writeRawFile(path, raw)
  return parseSettings(raw)
}
