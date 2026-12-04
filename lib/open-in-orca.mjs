// Opens a URL as a tab in Orca's built-in browser via the public `orca` CLI,
// falling back to the default browser when Orca can't take it (no worktree
// open, runtime unreachable, CLI missing).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExternal, orcaCliCandidates } from './platform.mjs'

const execFileAsync = promisify(execFile)

// cmd.exe treats these specially even inside quotes; none of our arguments
// (127.0.0.1:port/base64url-secret/, ids, flags) can contain them.
const CMD_META = /["%^&|<>!\r\n]/

/**
 * How to run the Orca CLI. orca.cmd on Windows is a batch file: it is run by
 * cmd.exe itself, with a command line built and quoted here, instead of Node's
 * `shell: true` (which joins arguments unescaped and is deprecated, DEP0190).
 * Exported for tests.
 */
export function orcaInvocation(cli, args, env = process.env) {
  const all = [...args, '--json']
  if (!cli.toLowerCase().endsWith('.cmd')) return { file: cli, args: all, options: {} }
  for (const part of [cli, ...all]) {
    if (CMD_META.test(part)) throw new Error(`refusing to pass ${JSON.stringify(part)} to cmd.exe`)
  }
  const line = [cli, ...all].map((part) => `"${part}"`).join(' ')
  return {
    file: env.ComSpec || env.COMSPEC || 'cmd.exe',
    // /s /c "<line>": cmd strips the outer quotes and runs the line as written.
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true }
  }
}

function runOrca(cli, args) {
  const run = orcaInvocation(cli, args)
  return execFileAsync(run.file, run.args, { timeout: 15_000, windowsHide: true, ...run.options })
}

/** Page id of a tab in the active worktree already showing `url`, if any. */
async function findOpenTab(cli, url) {
  try {
    const { stdout } = await runOrca(cli, ['tab', 'list', '--worktree', 'active'])
    const tabs = JSON.parse(stdout)?.result?.tabs ?? []
    return tabs.find((tab) => typeof tab.url === 'string' && tab.url.startsWith(url))?.browserPageId ?? null
  } catch {
    return null
  }
}

/**
 * Shows `url` in Orca: switches to a tab that already has it (one tab per
 * worktree, which is also the tab Orca mobile shows), otherwise opens one.
 * Returns where it ended up: 'orca' or 'browser'.
 */
export async function openUrl(url, log = () => {}) {
  for (const cli of orcaCliCandidates()) {
    try {
      const pageId = await findOpenTab(cli, url)
      if (pageId) {
        await runOrca(cli, ['tab', 'switch', '--page', pageId, '--worktree', 'active', '--focus'])
      } else {
        await runOrca(cli, ['tab', 'create', '--url', url])
      }
      return 'orca'
    } catch (error) {
      log(`orca tab via ${cli} failed: ${error?.stderr?.trim() || error?.message}`)
    }
  }
  await openExternal(url)
  return 'browser'
}
