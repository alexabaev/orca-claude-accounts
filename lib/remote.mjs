// Remote hosts: SSH workspaces where Orca runs Claude Code on another machine.
// The plugin runs on this computer, so a switch would otherwise only reach the
// local ~/.claude/settings.json. For each configured host the same env (token,
// and the proxy unless turned off for that host) is written into the remote
// ~/.claude/settings.json over the user's own `ssh`.
//
// - ssh runs with BatchMode: no password prompts; key or agent auth only.
// - The token travels on ssh's stdin, never on a command line.
// - The remote file is read, merged here (claude-env.mjs) and written back
//   atomically with mode 600; everything else in it is kept.
// - Only a POSIX shell is needed on the remote host.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { applyClaudeEnv, parseSettingsText } from './claude-env.mjs'

// user@host, user@host:port, ssh://user@host:port, [v6addr]:port or an
// ~/.ssh/config alias. ssh itself takes the port only as -p, so it is split off.
const DEST_PATTERN = /^(?!-)[A-Za-z0-9._@%:-]{1,255}$/

/** `{ dest, port }` for ssh, or throws. */
export function parseDestination(input) {
  let text = String(input ?? '').trim()
  let port = null
  const uri = /^ssh:\/\/([^/?#]+)\/?$/i.exec(text)
  if (uri) text = uri[1]
  const bracket = /^((?:[^@[\]]+@)?)\[([0-9A-Fa-f:.%]+)\](?::(\d{1,5}))?$/.exec(text)
  if (bracket) {
    text = bracket[1] + bracket[2]
    port = bracket[3] ?? null
  } else {
    const withPort = /^([^:]+):(\d{1,5})$/.exec(text)
    if (withPort) {
      text = withPort[1]
      port = withPort[2]
    }
  }
  if (!DEST_PATTERN.test(text) || (port !== null && (Number(port) < 1 || Number(port) > 65535))) {
    throw new Error(`not a valid ssh destination: "${String(input ?? '').trim()}" (use user@host, user@host:port or an alias from ~/.ssh/config)`)
  }
  return { dest: text, port: port === null ? null : Number(port) }
}

export function normalizeHost(input) {
  parseDestination(input)
  return String(input).trim()
}

/** `[{ host, proxy }]` from config.json → remoteHosts, invalid entries dropped. */
export function parseRemoteHosts(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const entry of raw) {
    try {
      const host = normalizeHost(typeof entry === 'string' ? entry : entry?.host)
      if (seen.has(host)) continue
      seen.add(host)
      out.push({ host, proxy: typeof entry === 'object' && entry !== null ? entry.proxy !== false : true })
    } catch {
      // skip
    }
  }
  return out
}

// The ssh a terminal would run. On Windows that is the built-in OpenSSH client;
// a GUI app's PATH can find another ssh.exe first (Git's, an old one), or none.
export function sshBinary(env = process.env, platform = process.platform) {
  if (env.CLAUDE_ACCOUNTS_SSH) return env.CLAUDE_ACCOUNTS_SSH
  if (platform === 'win32') {
    const builtIn = join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
    if (existsSync(builtIn)) return builtIn
  }
  return 'ssh'
}

// Windows variables names are case-insensitive: find a key in any case.
const keyOf = (env, name) => Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())
const getVar = (env, name) => {
  const key = keyOf(env, name)
  return key ? env[key] : undefined
}
const setIfMissing = (env, name, value, missing) => {
  if (getVar(env, name)) return
  const key = keyOf(env, name)
  if (key) delete env[key]
  env[name] = value
  missing.push(name)
}

/**
 * The environment ssh runs with. Orca starts plugins with a trimmed environment;
 * Windows OpenSSH then exits 255 before it writes a single log line (it needs to
 * resolve the user and its profile). The standard Windows variables are put back
 * from the system when missing. Returns the env; `sshEnv.missing` lists what was added.
 */
export function sshEnv(env = process.env, platform = process.platform, os = { homedir, hostname, tmpdir, userInfo }) {
  const out = { ...env }
  const missing = []
  const home = os.homedir()
  setIfMissing(out, 'HOME', home, missing)
  if (platform === 'win32') {
    const systemRoot = getVar(out, 'SystemRoot') || getVar(out, 'windir') || 'C:\\Windows'
    const systemDrive = systemRoot.slice(0, 2)
    let user = ''
    try {
      user = os.userInfo().username
    } catch {
      user = home.split(/[\\/]/).pop() ?? ''
    }
    setIfMissing(out, 'SystemRoot', systemRoot, missing)
    setIfMissing(out, 'windir', systemRoot, missing)
    setIfMissing(out, 'SystemDrive', systemDrive, missing)
    setIfMissing(out, 'ProgramData', `${systemDrive}\\ProgramData`, missing)
    setIfMissing(out, 'ALLUSERSPROFILE', `${systemDrive}\\ProgramData`, missing)
    setIfMissing(out, 'ProgramFiles', `${systemDrive}\\Program Files`, missing)
    setIfMissing(out, 'ComSpec', `${systemRoot}\\System32\\cmd.exe`, missing)
    setIfMissing(out, 'USERPROFILE', home, missing)
    setIfMissing(out, 'HOMEDRIVE', home.slice(0, 2), missing)
    setIfMissing(out, 'HOMEPATH', home.slice(2) || '\\', missing)
    setIfMissing(out, 'APPDATA', `${home}\\AppData\\Roaming`, missing)
    setIfMissing(out, 'LOCALAPPDATA', `${home}\\AppData\\Local`, missing)
    setIfMissing(out, 'TEMP', os.tmpdir(), missing)
    setIfMissing(out, 'TMP', os.tmpdir(), missing)
    if (user) setIfMissing(out, 'USERNAME', user, missing)
    setIfMissing(out, 'USERDOMAIN', getVar(out, 'COMPUTERNAME') || os.hostname(), missing)
    setIfMissing(out, 'COMPUTERNAME', os.hostname(), missing)
    setIfMissing(out, 'PATHEXT', '.COM;.EXE;.BAT;.CMD', missing)
    // System32 and its OpenSSH folder on PATH, whatever the key's case.
    const pathKey = keyOf(out, 'PATH') ?? 'Path'
    const parts = String(out[pathKey] ?? '').split(';').filter(Boolean)
    const need = [`${systemRoot}\\System32`, `${systemRoot}\\System32\\OpenSSH`, systemRoot]
    const lower = parts.map((part) => part.toLowerCase())
    const add = need.filter((dir) => !lower.includes(dir.toLowerCase()))
    if (add.length) {
      out[pathKey] = [...parts, ...add].join(';')
      missing.push('PATH entries')
    }
  }
  sshEnv.missing = missing
  return out
}
sshEnv.missing = []
const SSH_TIMEOUT_MS = 25_000

export function sshArgs(host, command) {
  const { dest, port } = parseDestination(host)
  return [
    // LogLevel=ERROR: show why a connection failed even when ~/.ssh/config says QUIET.
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'LogLevel=ERROR', '-T',
    ...(port ? ['-p', String(port)] : []),
    dest,
    command
  ]
}

// Windows: ssh.exe started without a console (Node's windowsHide) can exit 255
// without a word. If that happens once, run it with a console from then on.
let hideConsole = true

export function sshRun(host, command, input = '', extraArgs = [], { hide = hideConsole } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      const args = sshArgs(host, command)
      args.splice(args.length - 2, 0, ...extraArgs)
      child = spawn(sshBinary(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: hide, env: sshEnv() })
    } catch (error) {
      resolve({ code: -1, stdout, stderr: error.message })
      return
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), SSH_TIMEOUT_MS)
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: error.code === 'ENOENT' ? '`ssh` was not found on this computer' : error.message })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code: code ?? (signal ? 124 : -1), stdout, stderr })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

const BEGIN = '__ORCA_CLAUDE_ACCOUNTS_BEGIN__'
const END = '__ORCA_CLAUDE_ACCOUNTS_END__'

const READ_SCRIPT = `f="$HOME/.claude/settings.json"; printf '%s\\n' ${BEGIN}; if [ -f "$f" ]; then cat "$f"; fi; printf '\\n%s\\n' ${END}`
const WRITE_SCRIPT = [
  'set -e',
  'umask 077',
  'd="$HOME/.claude"',
  'mkdir -p "$d"',
  'f="$d/settings.json"',
  // Dotfile managers: replace the real file, not the link.
  'if [ -L "$f" ]; then f=$(readlink -f "$f"); fi',
  't="$f.orca-claude-accounts.$$"',
  'cat > "$t"',
  'chmod 600 "$t"',
  'mv "$t" "$f"',
  `printf '%s\\n' ${END}`
].join('; ')

function sshError(result) {
  const line = result.stderr.trim().split('\n').filter(Boolean).pop() ?? ''
  if (result.code === 124) return 'ssh timed out'
  if (result.code === 255 || result.code === -1) {
    if (!line) return `ssh failed (exit ${result.code}); try in a terminal: ssh -o BatchMode=yes <host> true`
    return /^ssh[:\s]/i.test(line) || line.startsWith('`ssh`') ? line : `ssh: ${line}`
  }
  return line || `remote command failed (exit ${result.code})`
}

const silent = (result) => (result.code === 255 || result.code === -1) && !result.stderr.trim()

/** sshRun, falling back to a visible console on Windows when the hidden one fails silently. */
async function sshRunAdaptive(host, command, input = '') {
  const result = await sshRun(host, command, input)
  if (process.platform !== 'win32' || !hideConsole || !silent(result)) return result
  const retry = await sshRun(host, command, input, [], { hide: false })
  if (retry.code === 0) hideConsole = false
  return retry
}

/**
 * When ssh fails without a word, run it once more with -v, logging to a file
 * (-E) in case its stderr is lost, and keep the last lines that explain. This
 * stays on this computer: it is shown on the Manage page only.
 */
async function explain(host, result) {
  const message = sshError(result)
  if (!silent(result)) return message
  const dir = await mkdtemp(join(tmpdir(), 'orca-claude-accounts-ssh-'))
  const log = join(dir, 'ssh.log')
  let text = ''
  try {
    const verbose = await sshRun(host, 'true', '', ['-v', '-E', log])
    text = (await readFile(log, 'utf8').catch(() => '')) || verbose.stderr
    if (verbose.code === 0) text = `connects with -v (exit 0); ${text}`
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^OpenSSH_/.test(line))
  const tail = lines.slice(-4).join(' | ')
  sshEnv()
  const env = `added: ${sshEnv.missing.length ? sshEnv.missing.join(',') : 'nothing'}; console=${hideConsole ? 'hidden' : 'visible'}`
  return `${message.replace(/; try in a terminal.*$/, '')} — ${sshBinary()} [${env}]: ${tail || 'no output, not even with -v -E'}`
}

/** Reads the remote settings.json as an object ({} when it does not exist). */
export async function readRemoteSettings(host) {
  const result = await sshRunAdaptive(host, READ_SCRIPT)
  // Windows OpenSSH can end lines with \r\n.
  result.stdout = result.stdout.replace(/\r\n/g, '\n')
  const begin = result.stdout.indexOf(`${BEGIN}\n`)
  const end = result.stdout.lastIndexOf(`\n${END}`)
  if (result.code !== 0 || begin < 0 || end < begin) throw new Error(await explain(host, result))
  // Login banners or shell noise before the marker are ignored.
  const text = result.stdout.slice(begin + BEGIN.length + 1, end)
  return parseSettingsText(text, `${host}:~/.claude/settings.json`)
}

export async function writeRemoteSettings(host, settings) {
  const result = await sshRunAdaptive(host, WRITE_SCRIPT, `${JSON.stringify(settings, null, 2)}\n`)
  if (result.code !== 0 || !result.stdout.includes(END)) throw new Error(await explain(host, result))
}

// One sync at a time per host, so two quick switches land in order.
const queues = new Map()

/**
 * Brings one host in line: `token` (or none) and, when `entry.proxy`, `proxyEnv`.
 * `backups` loads and saves this host's record of the user's own proxy values;
 * both run inside the host's queue, so a later sync always sees the newest record.
 */
export function syncHost(entry, token, proxyEnv, backups) {
  const previous = queues.get(entry.host) ?? Promise.resolve()
  const run = previous.then(async () => {
    const settings = await readRemoteSettings(entry.host)
    const next = applyClaudeEnv(settings, token, entry.proxy ? proxyEnv : {}, await backups.load())
    await writeRemoteSettings(entry.host, next.settings)
    await backups.save(next.backup)
  })
  queues.set(entry.host, run.catch(() => {}))
  return run
}
