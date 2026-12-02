import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { normalizeHost, parseRemoteHosts } from '../lib/remote.mjs'

// A fake `ssh`: runs the remote command with HOME=<remote root>/<host>, prints a
// login banner first, and refuses hosts named down*. Written at test time, so
// the repository ships no executables.
const root = await mkdtemp(join(tmpdir(), 'claude-accounts-remote-'))
const remotes = join(root, 'remotes')
const fakeSsh = join(root, 'ssh')
await writeFile(
  fakeSsh,
  `#!/bin/sh
host=""; cmd=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    -T) shift ;;
    -p) echo "$2" > "${remotes}/.last-port"; shift 2 ;;
    -v) verbose=1; shift ;;
    -E) logfile="$2"; shift 2 ;;
    *) if [ -z "$host" ]; then host="$1"; else cmd="$1"; fi; shift ;;
  esac
done
case "$host" in down*) echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255 ;; esac
case "$host" in mute*) if [ -n "$verbose" ]; then printf 'debug1: Will attempt key: id_ed25519\nLoad key: no such file\n' > "\${logfile:-/dev/stderr}"; fi; exit 255 ;; esac
mkdir -p "${remotes}/$host"
echo "Welcome to $host"
HOME="${remotes}/$host" exec sh -c "$cmd"
`
)
await chmod(fakeSsh, 0o755)

process.env.CLAUDE_ACCOUNTS_ROOT = join(root, 'local')
process.env.CLAUDE_ACCOUNTS_SKIP_CHECK = '1'
process.env.CLAUDE_ACCOUNTS_SECRET_BACKEND = 'file'
process.env.CLAUDE_ACCOUNTS_SSH = fakeSsh
const store = await import('../lib/store.mjs')

after(async () => {
  for (const key of ['CLAUDE_ACCOUNTS_ROOT', 'CLAUDE_ACCOUNTS_SKIP_CHECK', 'CLAUDE_ACCOUNTS_SECRET_BACKEND', 'CLAUDE_ACCOUNTS_SSH']) {
    delete process.env[key]
  }
  await rm(root, { recursive: true, force: true })
})

const remoteSettingsPath = (host) => join(remotes, host, '.claude', 'settings.json')
const remoteEnv = async (host) => JSON.parse(await readFile(remoteSettingsPath(host), 'utf8')).env ?? {}

test('ports are passed with -p, never inside the host name', async () => {
  const { sshArgs, parseDestination } = await import('../lib/remote.mjs')
  assert.deepEqual(parseDestination('alexa@srvdocker08:22022'), { dest: 'alexa@srvdocker08', port: 22022 })
  assert.deepEqual(parseDestination('ssh://alexa@srvdocker08:22022'), { dest: 'alexa@srvdocker08', port: 22022 })
  assert.deepEqual(parseDestination('ssh://srv'), { dest: 'srv', port: null })
  assert.deepEqual(parseDestination('me@[fe80::1]:2200'), { dest: 'me@fe80::1', port: 2200 })
  assert.deepEqual(parseDestination('my-alias'), { dest: 'my-alias', port: null })
  assert.throws(() => parseDestination('host:99999'), /not a valid ssh destination/)
  const { sshBinary, sshEnv } = await import('../lib/remote.mjs')
  assert.equal(sshBinary({ CLAUDE_ACCOUNTS_SSH: '/x/ssh' }), '/x/ssh')
  assert.equal(sshBinary({}, 'linux'), 'ssh')
  const fakeOs = { homedir: () => 'C:\\Users\\alexa', hostname: () => 'PC1', tmpdir: () => 'C:\\Users\\alexa\\AppData\\Local\\Temp', userInfo: () => ({ username: 'alexa' }) }
  const win = sshEnv({ Path: 'C:\\Tools', windir: 'C:\\WINDOWS' }, 'win32', fakeOs)
  assert.equal(win.USERPROFILE, 'C:\\Users\\alexa')
  assert.equal(win.SystemRoot, 'C:\\WINDOWS')
  assert.equal(win.HOMEDRIVE, 'C:')
  assert.equal(win.HOMEPATH, '\\Users\\alexa')
  assert.equal(win.ProgramData, 'C:\\ProgramData')
  assert.equal(win.USERNAME, 'alexa')
  assert.equal(win.Path, 'C:\\Tools;C:\\WINDOWS\\System32;C:\\WINDOWS\\System32\\OpenSSH;C:\\WINDOWS', 'one PATH key, extended')
  assert.equal(Object.keys(win).filter((k) => k.toLowerCase() === 'path').length, 1)
  assert.ok(sshEnv.missing.includes('USERNAME'))
  const full = sshEnv({ SystemRoot: 'C:\\Windows', USERNAME: 'x', userprofile: 'C:\\Users\\x' }, 'win32', fakeOs)
  assert.equal(full.userprofile, 'C:\\Users\\x', 'existing values win, in any case')
  assert.equal(full.USERPROFILE, undefined)
  assert.ok(sshEnv({}, 'linux').HOME)
  const args = sshArgs('alexa@srvdocker08:22022', 'true')
  assert.ok(args.includes('LogLevel=ERROR'))
  assert.deepEqual(args.slice(-4), ['-p', '22022', 'alexa@srvdocker08', 'true'])
  assert.deepEqual(sshArgs('srv', 'true').slice(-2), ['srv', 'true'])
})

test('host names are validated', () => {
  assert.equal(normalizeHost(' alexa@srvdocker08 '), 'alexa@srvdocker08')
  assert.equal(normalizeHost('my-alias'), 'my-alias')
  assert.throws(() => normalizeHost('-oProxyCommand=x'), /not a valid ssh destination/)
  assert.throws(() => normalizeHost('a b'), /not a valid ssh destination/)
  assert.deepEqual(parseRemoteHosts(['a', { host: 'b', proxy: false }, 'a', { host: '-x' }]), [
    { host: 'a', proxy: true },
    { host: 'b', proxy: false }
  ])
})

test('switching reaches remote hosts, keeping their own settings', async () => {
  await mkdir(join(remotes, 'srv', '.claude'), { recursive: true })
  await writeFile(remoteSettingsPath('srv'), JSON.stringify({ model: 'opus', env: { HTTPS_PROXY: 'http://srv-own:1', KEEP: 'x' } }))
  await store.addAccount('pro kz', 'sk-ant-oat01-aaaa')
  await store.addAccount('home', 'sk-ant-oat01-bbbb')

  const added = await store.addRemoteHost('srv')
  assert.equal(added.ok, true)
  await store.addRemoteHost('fresh', { proxy: false })

  await store.useAccount('1')
  let env = await remoteEnv('srv')
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-aaaa')
  assert.equal(env.KEEP, 'x')
  assert.equal(env.HTTPS_PROXY, 'http://srv-own:1', 'no plugin proxy yet')
  assert.equal(JSON.parse(await readFile(remoteSettingsPath('srv'), 'utf8')).model, 'opus')
  assert.equal((await stat(remoteSettingsPath('srv'))).mode & 0o777, 0o600)
  assert.equal((await remoteEnv('fresh')).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-aaaa', 'a host without settings.json gets one')

  await store.setProxy('global', { https: 'http://bob@proxy.corp:3128', passwords: { https: 'pw' } })
  env = await remoteEnv('srv')
  assert.equal(env.HTTPS_PROXY, 'http://bob:pw@proxy.corp:3128')
  assert.equal((await remoteEnv('fresh')).HTTPS_PROXY, undefined, 'proxy off for this host')

  await store.useAccount('2')
  assert.equal((await remoteEnv('srv')).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-bbbb')
  assert.equal((await store.readRemoteStatus()).srv.account, 'home', 'status names the account just switched to')

  await store.setProxyMode('global', 'off')
  assert.equal((await remoteEnv('srv')).HTTPS_PROXY, 'http://srv-own:1', "the host's own proxy comes back")

  await store.useNone()
  env = await remoteEnv('srv')
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.KEEP, 'x')

  const status = await store.readRemoteStatus()
  assert.equal(status.srv.ok, true)
  assert.equal(status.srv.account, null)
})

test('an unreachable host does not block the switch and reports why', async () => {
  await store.addRemoteHost('down-box').then((result) => {
    assert.equal(result.ok, false)
    assert.match(result.error, /Connection refused/)
  })
  const account = await store.useAccount('1')
  assert.equal(account.label, 'pro kz')
  const status = await store.readRemoteStatus()
  assert.equal(status['down-box'].ok, false)
  assert.equal(status.srv.ok, true)
  assert.equal((await remoteEnv('srv')).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-aaaa')
})

test('removing a host takes the token back out of it', async () => {
  const result = await store.removeRemoteHost('srv')
  assert.equal(result.cleaned, true)
  const env = await remoteEnv('srv')
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  assert.equal(env.HTTPS_PROXY, 'http://srv-own:1')
  assert.ok(!(await store.readRemoteHosts()).some((entry) => entry.host === 'srv'))
  assert.equal((await store.readRemoteStatus()).srv, undefined)
  // A host that cannot be reached is still removed from the list.
  const down = await store.removeRemoteHost('down-box')
  assert.match(String(down.cleaned), /Connection refused/)
})

test('a broken remote settings.json is never overwritten', async () => {
  await mkdir(join(remotes, 'broken', '.claude'), { recursive: true })
  await writeFile(remoteSettingsPath('broken'), '{ not json')
  const result = await store.addRemoteHost('broken')
  assert.equal(result.ok, false)
  assert.match(result.error, /not valid JSON/)
  assert.equal(await readFile(remoteSettingsPath('broken'), 'utf8'), '{ not json')
})

test('a host with a port syncs through -p', async () => {
  const result = await store.addRemoteHost('porty@box:22022')
  assert.equal(result.ok, true)
  assert.equal((await readFile(join(remotes, '.last-port'), 'utf8')).trim(), '22022')
  assert.ok((await store.readRemoteHosts()).some((entry) => entry.host === 'porty@box:22022'))
  await store.removeRemoteHost('porty@box:22022')
})

test('a silent ssh failure is explained with ssh -v', async () => {
  const result = await store.addRemoteHost('mute-box')
  assert.equal(result.ok, false)
  assert.match(result.error, /exit 255/)
  assert.match(result.error, /Load key: no such file/)
  await store.removeRemoteHost('mute-box', { cleanup: false })
})

test('turning off removes token and proxy everywhere and keeps them off', async () => {
  await store.addRemoteHost('offbox')
  await store.setProxy('global', { https: 'http://p.corp:3128' })
  await store.useAccount('1')
  assert.equal((await remoteEnv('offbox')).HTTPS_PROXY, 'http://p.corp:3128')
  const local = async () => JSON.parse(await readFile(store.claudeSettingsPath(), 'utf8')).env ?? {}
  assert.equal((await local()).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-aaaa')

  const results = await store.turnOff()
  assert.equal(results.find((r) => r.host === 'offbox').ok, true)
  for (const env of [await local(), await remoteEnv('offbox')]) {
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
    assert.equal(env.HTTPS_PROXY, undefined)
  }
  const state = await store.status()
  assert.equal(state.off, true)
  assert.equal(state.active, null)
  assert.equal(state.drift, false)

  // Proxy edits and re-syncs while off write nothing.
  await store.setProxy('global', { https: 'http://other:1' })
  await store.syncRemoteHosts()
  assert.equal((await local()).HTTPS_PROXY, undefined)
  assert.equal((await remoteEnv('offbox')).HTTPS_PROXY, undefined)

  // Choosing an account turns it back on.
  await store.useAccount('2')
  assert.equal((await store.status()).off, false)
  assert.equal((await remoteEnv('offbox')).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-bbbb')
  assert.equal((await remoteEnv('offbox')).HTTPS_PROXY, 'http://other:1')

  // So does the default login (which keeps the global proxy).
  await store.turnOff()
  await store.useNone()
  assert.equal((await store.status()).off, false)
  assert.equal((await local()).HTTPS_PROXY, 'http://other:1')
  await store.setProxyMode('global', 'off')
  await store.removeRemoteHost('offbox')
})
