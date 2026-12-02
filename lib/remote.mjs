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
import { homedir } from 'node:os'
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

// ssh finds ~/.ssh (keys, known_hosts, config) through HOME, or USERPROFILE on
// Windows. Apps started from a launcher do not always pass them on.
export function sshEnv(env = process.env, platform = process.platform) {
  const home = homedir()
  const out = { ...env }
  if (!out.HOME) out.HOME = home
  if (platform === 'win32' && !out.USERPROFILE) out.USERPROFILE = home
  return out
}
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

export function sshRun(host, command, input = '', extraArgs = []) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      const args = sshArgs(host, command)
      args.splice(args.length - 2, 0, ...extraArgs)
      child = spawn(sshBinary(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: sshEnv() })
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

/**
 * When ssh fails without a word, run it once more with -v and keep the last
 * lines that explain (stays on this computer: shown in the Manage page only).
 */
async function explain(host, result) {
  const message = sshError(result)
  if (result.stderr.trim() || (result.code !== 255 && result.code !== -1)) return message
  const verbose = await sshRun(host, 'true', '', ['-v'])
  const lines = verbose.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^OpenSSH_/.test(line))
  const tail = lines.slice(-3).join(' | ')
  return `${message.replace(/; try in a terminal.*$/, '')} — ssh ${sshBinary()}: ${tail || 'no output'}`
}

/** Reads the remote settings.json as an object ({} when it does not exist). */
export async function readRemoteSettings(host) {
  const result = await sshRun(host, READ_SCRIPT)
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
  const result = await sshRun(host, WRITE_SCRIPT, `${JSON.stringify(settings, null, 2)}\n`)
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
