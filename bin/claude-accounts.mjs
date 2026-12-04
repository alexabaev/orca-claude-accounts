#!/usr/bin/env node
// CLI companion to the Orca plugin: same store, usable from any terminal.
import { createInterface } from 'node:readline'
import { openUrl } from '../lib/open-in-orca.mjs'
import { BACKEND_LABELS } from '../lib/secrets.mjs'
import { parseProxyUrl } from '../lib/proxy.mjs'
import { runClaude } from '../lib/run.mjs'
import { ensureManagerServer } from '../lib/server-process.mjs'
import { DEFAULTS } from '../lib/settings.mjs'
import {
  accountRow,
  addAccount,
  sameOrgNote,
  checkAccounts,
  addRemoteHost,
  readRemoteHosts,
  readRemoteStatus,
  removeRemoteHost,
  syncRemoteHosts,
  proxyOverview,
  setProxy,
  setProxyMode,
  refreshUsage,
  removeAccount,
  renameAccount,
  readSettings,
  settingsPath,
  status,
  tokenFor,
  turnOff,
  updateToken,
  useAccount,
  useNext,
  useNone,
  writeSetting
} from '../lib/store.mjs'

const USAGE = `claude-accounts — switch Claude Code between setup-token accounts

  claude-accounts                    list accounts (● = in use)
  claude-accounts ui                 open the account manager (Orca tab, else browser)
  claude-accounts url                print the account manager's address (for any browser
                                     on this computer; keep it private, it is the key)
  claude-accounts add <label>        add an account; paste its \`claude setup-token\` token
  claude-accounts use <slot|label>   switch
  claude-accounts next               switch to the next account
  claude-accounts usage [slot|label] show 5-hour / 7-day usage (one tiny request per account)
  claude-accounts usage --raw [slot] print the rate-limit headers Anthropic returns (diagnostics)
  claude-accounts check [slot|label] check tokens with Anthropic (all when omitted; uses no quota)
  claude-accounts token <slot|label> replace an account's token
  claude-accounts label <slot|label> <new label>
  claude-accounts rm <slot|label>    delete an account and its stored token
  claude-accounts off                remove the token; Claude Code falls back to /login
                                     (the global proxy still applies)
  claude-accounts disable            turn the plugin off: remove token AND proxy here and on
                                     remote hosts, restore your own values; accounts are kept
  claude-accounts run <slot|label> [-- claude args]
                                     start claude on that account in this terminal only;
                                     other sessions keep the account in use
  claude-accounts proxy              show the proxy of every account
  claude-accounts proxy set <url> [--http <url>] [--no-proxy <list>] [--for <slot|label>]
                                     global proxy, or one account's own (--for); <url> is
                                     used for https and, without --http, for http too;
                                     http://user@host:port asks for the password
  claude-accounts proxy off [--for <slot|label>]
                                     remove the global proxy / connect this account directly
  claude-accounts proxy inherit --for <slot|label>
                                     the account uses the global proxy again
  claude-accounts proxy test [slot|label]
                                     check tokens through their proxies (uses no quota)
  claude-accounts remote             list SSH hosts the account is copied to, with status
  claude-accounts remote add <host> [--no-proxy]
                                     copy the account (and proxy) into ~/.claude/settings.json
                                     on <host> (user@host or an ~/.ssh/config alias) at every switch
  claude-accounts remote proxy <host> on|off
                                     send the proxy to that host or not
  claude-accounts remote rm <host> [--keep]
                                     stop; without --keep, take the token back out of the host
  claude-accounts remote sync [host] send the current account again
  claude-accounts config [key [value|default]]
                                     show or change settings (usagePollMinutes, probeModel)

Token input: hidden prompt, or pipe it: pbpaste | claude-accounts add "Work"`

function redactUrl(url) {
  if (!url) return ''
  const parsed = new URL(url)
  if (parsed.password) parsed.password = '***'
  return parsed.toString().replace(/\/$/, '')
}

/** Pulls `--name value` options out of an argument list. */
function takeOptions(args, names) {
  const options = {}
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const name = names.find((candidate) => args[i] === `--${candidate}`)
    if (name) {
      if (args[i + 1] === undefined) throw new Error(`--${name} needs a value`)
      options[name] = args[++i]
    } else {
      rest.push(args[i])
    }
  }
  return { options, rest }
}

async function readToken(prompt = 'Paste token (sk-ant-oat01-…): ') {
  if (!process.stdin.isTTY) {
    let data = ''
    for await (const chunk of process.stdin) data += chunk
    return data
  }
  // Hidden prompt: mute echo so the token never lands in the scrollback.
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
  let muted = false
  rl._writeToOutput = (text) => {
    if (!muted) process.stdout.write(text)
  }
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close()
      process.stdout.write('\n')
      resolve(answer)
    })
    muted = true
  })
}

async function printList() {
  const snapshot = await status()
  if (!snapshot.accounts.length) {
    console.log('No accounts yet. Add one with: claude-accounts add "<label>"')
    return
  }
  for (const account of snapshot.accounts) console.log(accountRow(account))
  if (!snapshot.active) console.log('(no token in use: Claude Code uses its /login session)')
  if (snapshot.drift) {
    console.log('⚠ ~/.claude/settings.json holds a different token than the active account.')
  }
}

const switched = (account) =>
  console.log(`Switched to "${account.label}". Running and new Claude Code sessions use it.`)

function need(value, usage) {
  if (!value) throw new Error(`usage: ${usage}`)
  return value
}

async function main([command, arg, ...rest]) {
  switch (command) {
    case undefined:
    case 'list':
    case 'ls':
      return printList()
    case 'ui': {
      const url = await ensureManagerServer()
      const where = await openUrl(url)
      console.log(`Account manager opened in ${where === 'orca' ? 'an Orca tab' : 'your browser'}: ${url}`)
      return
    }
    case 'url': {
      // The address stays the same across restarts (same port and secret) unless
      // the port is taken; treat it like a password.
      console.log(await ensureManagerServer())
      return
    }
    case 'add': {
      const label = need([arg, ...rest].join(' ').trim(), 'claude-accounts add <label>')
      const account = await addAccount(label, await readToken())
      const note = sameOrgNote(account)
      if (note) console.log(`Note: ${note}.`)
      console.log(`Added "${account.label}" (token stored in the ${BACKEND_LABELS[account.secretBackend] ?? account.secretBackend}). Switch with: claude-accounts use ${(await status()).accounts.length}`)
      return
    }
    case 'use':
      return switched(await useAccount(need([arg, ...rest].join(' '), 'claude-accounts use <slot|label>')))
    case 'next':
      return switched(await useNext())
    case 'usage': {
      const words = [arg, ...rest].filter((part) => part !== undefined)
      const raw = words.includes('--raw')
      const ref = words.filter((part) => part !== '--raw').join(' ').trim()
      const time = (iso) => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '?')
      for (const account of await refreshUsage(ref || undefined, { raw })) {
        const u = account.usage
        if (raw) {
          console.log(`── ${account.label}`)
          for (const [name, value] of Object.entries(u.headers ?? {})) console.log(`   ${name}: ${value}`)
          if (!u.headers) console.log(`   (no response: ${u.error})`)
          continue
        }
        if (!u.ok) {
          console.log(`${account.label}: ${u.error}`)
          continue
        }
        const win = (w) => (w ? `${String(w.percent).padStart(5)}% (resets ${time(w.resetsAt)})` : '   n/a')
        const flag = u.status === 'rejected' ? '  ⛔ limit reached' : ''
        const extra = (u.extra ?? []).map((w) => `   ${w.label} ${win(w)}`).join('')
        console.log(`${account.label.padEnd(22)} 5h ${win(u.fiveHour)}   7d ${win(u.sevenDay)}${extra}${flag}`)
      }
      return
    }
    case 'check': {
      const ref = [arg, ...rest].join(' ').trim()
      for (const account of await checkAccounts(ref || undefined)) {
        const who = account.email ?? (account.orgId ? `org ${account.orgId.slice(0, 8)}… (email unknown)` : 'account unknown')
        console.log(`${account.lastCheck.state.padEnd(8)} ${account.label} — ${who} — ${account.lastCheck.message}`)
      }
      return
    }
    case 'token': {
      const ref = need([arg, ...rest].join(' '), 'claude-accounts token <slot|label>')
      const account = await updateToken(ref, await readToken())
      console.log(`Updated the token of "${account.label}".`)
      return
    }
    case 'label':
    case 'rename': {
      const label = rest.join(' ')
      need(arg && label, 'claude-accounts label <slot|label> <new label>')
      const account = await renameAccount(arg, label)
      console.log(`Label is now "${account.label}".`)
      return
    }
    case 'off':
      await useNone()
      console.log('Token removed; Claude Code falls back to its /login session.')
      return
    case 'disable':
    case 'turn-off': {
      const remotes = await turnOff()
      console.log('Turned off: token and proxy removed from ~/.claude/settings.json; your own values are back.')
      for (const result of remotes ?? []) {
        console.log(result.ok ? `  ✓ ${result.host}: cleaned` : `  ✕ ${result.host}: ${result.error}`)
      }
      console.log('Accounts are kept; `claude-accounts use <slot>` or `off` turns it back on.')
      return
    }
    case 'rm':
    case 'remove': {
      const account = await removeAccount(need([arg, ...rest].join(' '), 'claude-accounts rm <slot|label>'))
      console.log(`Removed "${account.label}".`)
      return
    }
    case 'run': {
      const all = [arg, ...rest].filter((part) => part !== undefined)
      const split = all.indexOf('--')
      const ref = (split === -1 ? all : all.slice(0, split)).join(' ').trim()
      const claudeArgs = split === -1 ? [] : all.slice(split + 1)
      need(ref, 'claude-accounts run <slot|label> [-- claude args]')
      const { account, token, proxy } = await tokenFor(ref)
      const via = proxy ? ` via proxy ${redactUrl(proxy.https || proxy.http)}` : ''
      console.error(`claude-accounts: starting Claude Code as "${account.label}"${via} (this terminal only)`)
      process.exitCode = await runClaude(token, claudeArgs, { proxy })
      return
    }
    case 'proxy': {
      const { options, rest: words } = takeOptions([arg, ...rest].filter((part) => part !== undefined), ['for', 'http', 'no-proxy'])
      const [action = 'show', ...more] = words
      const target = options.for ?? 'global'
      if (action === 'show') {
        const view = await proxyOverview()
        console.log(`global              ${view.global}`)
        for (const row of view.accounts) {
          const from = { own: 'own', off: 'off', global: 'global', none: '—' }[row.source]
          console.log(`${row.active ? '●' : '○'} ${row.slot}. ${row.label.padEnd(16)} [${from}] ${row.proxy}`)
        }
        return
      }
      if (action === 'set') {
        const httpsUrl = need(more[0], 'claude-accounts proxy set <url> [--http <url>] [--no-proxy <list>] [--for <slot|label>]')
        const httpUrl = options.http ?? httpsUrl
        const passwords = {}
        // A user name without a password: ask once (same proxy) or per URL.
        const asked = new Map()
        for (const [kind, url] of [['https', httpsUrl], ['http', httpUrl]]) {
          const parsed = parseProxyUrl(url)
          if (parsed.password || !new URL(parsed.url).username) continue
          if (!asked.has(parsed.url)) {
            const answer = (await readToken(`Password for ${parsed.url} (empty = none): `)).replace(/[\r\n]+$/, '')
            asked.set(parsed.url, answer || null)
          }
          passwords[kind] = asked.get(parsed.url)
        }
        const text = await setProxy(target, { https: httpsUrl, http: httpUrl, noProxy: options['no-proxy'], passwords })
        console.log(`${target === 'global' ? 'Global proxy' : `Proxy of "${target}"`}: ${text}`)
        console.log('Running Claude Code sessions pick up a proxy change after a restart (claude-accounts run … -- --continue).')
        return
      }
      if (action === 'off' || action === 'inherit') {
        if (action === 'inherit' && target === 'global') throw new Error('usage: claude-accounts proxy inherit --for <slot|label>')
        await setProxyMode(target, action)
        console.log(
          target === 'global'
            ? 'Global proxy removed.'
            : action === 'off'
              ? `"${target}" now connects directly.`
              : `"${target}" uses the global proxy again.`
        )
        return
      }
      if (action === 'test') {
        const ref = more.join(' ').trim()
        for (const account of await checkAccounts(ref || undefined)) {
          console.log(`${account.lastCheck.state.padEnd(8)} ${account.label} — ${account.lastCheck.message}`)
        }
        return
      }
      throw new Error(`unknown proxy action "${action}" (show, set, off, inherit, test)`)
    }
    case 'remote': {
      const words = [arg, ...rest].filter((part) => part !== undefined)
      const [action = 'list', host, value] = words.filter((part) => !part.startsWith('--'))
      const flags = new Set(words.filter((part) => part.startsWith('--')))
      const line = (result) =>
        result.ok
          ? `✓ ${result.host}: ${result.account ? `"${result.account}"` : 'default login (no token)'}${result.proxy ? ' + proxy' : ''}`
          : `✕ ${result.host}: ${result.error}`
      if (action === 'list' || action === 'ls') {
        const hosts = await readRemoteHosts()
        if (!hosts.length) {
          console.log('No remote hosts. Add one with: claude-accounts remote add <user@host or ssh alias>')
          return
        }
        const status = await readRemoteStatus()
        for (const entry of hosts) {
          const last = status[entry.host]
          const when = last ? ` (${new Date(last.at).toLocaleString()})` : ''
          const state = !last ? '· not synced yet' : last.ok ? `✓ ${last.account ? `"${last.account}"` : 'default login'}` : `✕ ${last.error}`
          console.log(`${entry.host.padEnd(24)} proxy ${entry.proxy ? 'on ' : 'off'}  ${state}${when}`)
        }
        return
      }
      if (action === 'add') {
        need(host, 'claude-accounts remote add <host> [--no-proxy]')
        console.log(line(await addRemoteHost(host, { proxy: !flags.has('--no-proxy') })))
        return
      }
      if (action === 'proxy') {
        need(host && (value === 'on' || value === 'off'), 'claude-accounts remote proxy <host> on|off')
        console.log(line(await addRemoteHost(host, { proxy: value === 'on' })))
        return
      }
      if (action === 'rm' || action === 'remove') {
        need(host, 'claude-accounts remote rm <host> [--keep]')
        const result = await removeRemoteHost(host, { cleanup: !flags.has('--keep') })
        console.log(
          result.cleaned === true
            ? `Removed ${host}; its token and proxy were taken out of its settings.json.`
            : result.cleaned === null
              ? `Removed ${host}; its settings.json was left as it is.`
              : `Removed ${host}, but could not clean it up: ${result.cleaned}`
        )
        return
      }
      if (action === 'sync') {
        const results = await syncRemoteHosts(host ?? null)
        if (!results.length) console.log('No remote hosts.')
        for (const result of results) console.log(line(result))
        return
      }
      throw new Error(`unknown remote action "${action}" (list, add, proxy, rm, sync)`)
    }
    case 'config': {
      if (!arg) {
        const current = await readSettings()
        for (const [key, value] of Object.entries(current)) {
          const note = value === DEFAULTS[key] ? '  (default)' : ''
          console.log(`${key.padEnd(18)} ${value}${note}`)
        }
        console.log(`\nfile: ${settingsPath()}`)
        return
      }
      if (rest.length === 0) {
        const current = await readSettings()
        if (!(arg in current)) throw new Error(`unknown setting "${arg}"`)
        console.log(current[arg])
        return
      }
      const next = await writeSetting(arg, rest.join(' '))
      console.log(`${arg} = ${next[arg]}`)
      return
    }
    case 'help':
    case '-h':
    case '--help':
      console.log(USAGE)
      return
    default:
      throw new Error(`unknown command "${command}"\n\n${USAGE}`)
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`claude-accounts: ${error.message}`)
  process.exit(1)
})
