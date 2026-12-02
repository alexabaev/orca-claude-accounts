// `claude-accounts run <slot>`: one Claude Code session on a chosen account,
// leaving every other session on the account in use.
//
// The switcher puts the active token in ~/.claude/settings.json → env, and
// Claude Code applies that env over the one it was started with. So the token
// for this session goes in through `--settings`, which Claude Code ranks above
// user, project and local settings. The file holds only the token, sits in the
// plugin's data folder with mode 600, and is removed when the session ends (or,
// after a crash, by the next `run`).
import { spawn } from 'node:child_process'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PROXY_ENV_KEYS, envFor } from './proxy.mjs'
import { TOKEN_ENV_KEY, configDir, readEnvBackup } from './store.mjs'

export const runDir = () => join(configDir(), 'run')

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** Removes override files left by sessions that are no longer running. */
export async function sweepStale(dir = runDir()) {
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    const pid = Number(/^session-(\d+)\.json$/.exec(name)?.[1])
    if (pid && pid !== process.pid && !alive(pid)) await rm(join(dir, name), { force: true })
  }
}

/**
 * Env for this one session's --settings: the token and this account's proxy.
 * A proxy variable the plugin put in settings.json for the account in use, but
 * which this account does not use, is set back to the user's own value (empty
 * when there was none), so it does not leak into this session. `backup` is the
 * plugin's record of the user's own values (store.readEnvBackup).
 */
export function overrideEnv(token, proxy, backup = {}) {
  const proxyEnv = envFor(proxy)
  const env = { [TOKEN_ENV_KEY]: token }
  for (const key of PROXY_ENV_KEYS) {
    if (proxyEnv[key]) env[key] = proxyEnv[key]
    else if (key in backup) env[key] = backup[key] ?? ''
  }
  return env
}

export async function writeOverride(token, dir = runDir(), proxy = null, backup = {}) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, `session-${process.pid}.json`)
  await writeFile(path, `${JSON.stringify({ env: overrideEnv(token, proxy, backup) })}\n`, { mode: 0o600 })
  return path
}

/** Arguments and environment for the child `claude`; exported for tests. */
export function launchPlan(token, overridePath, args, env = process.env, proxy = null) {
  const childEnv = { ...env, [TOKEN_ENV_KEY]: token }
  const proxyEnv = envFor(proxy)
  if (Object.keys(proxyEnv).length) {
    for (const key of PROXY_ENV_KEYS) {
      // Shell values (either case) would compete with the account's proxy.
      delete childEnv[key]
      delete childEnv[key.toLowerCase()]
      if (proxyEnv[key]) childEnv[key] = proxyEnv[key]
    }
  }
  return { file: 'claude', args: ['--settings', overridePath, ...args], env: childEnv }
}

/** Runs claude on `token` in this terminal; resolves with its exit code. */
export async function runClaude(token, args, { proxy = null, log = (line) => console.error(line) } = {}) {
  if (process.env.ANTHROPIC_API_KEY) {
    log('claude-accounts: ANTHROPIC_API_KEY is set and takes priority over the token; unset it to use the account.')
  }
  await sweepStale()
  const overridePath = await writeOverride(token, runDir(), proxy, await readEnvBackup())
  const plan = launchPlan(token, overridePath, args, process.env, proxy)
  // Ctrl+C belongs to claude: it reaches the whole process group, so this
  // wrapper must not die first and leave the override file behind.
  const ignore = () => {}
  process.on('SIGINT', ignore)
  process.on('SIGQUIT', ignore)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(plan.file, plan.args, { stdio: 'inherit', env: plan.env })
      child.on('error', (error) =>
        reject(error.code === 'ENOENT' ? new Error('`claude` is not on your PATH') : error)
      )
      child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)))
    })
  } finally {
    process.off('SIGINT', ignore)
    process.off('SIGQUIT', ignore)
    await rm(overridePath, { force: true })
  }
}
