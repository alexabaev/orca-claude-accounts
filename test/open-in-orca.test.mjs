import assert from 'node:assert/strict'
import { test } from 'node:test'
import { orcaInvocation } from '../lib/open-in-orca.mjs'

test('the orca binary runs directly, without a shell', () => {
  const run = orcaInvocation('/usr/local/bin/orca', ['tab', 'list'])
  assert.deepEqual(run, { file: '/usr/local/bin/orca', args: ['tab', 'list', '--json'], options: {} })
})

test('orca.cmd runs through cmd.exe with a quoted command line, no shell option', () => {
  const cli = 'C:\\Users\\John Smith\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.cmd'
  const run = orcaInvocation(cli, ['tab', 'create', '--url', 'http://127.0.0.1:42675/3dOisSmMgO2OvjGU/'], {
    ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe'
  })
  assert.equal(run.file, 'C:\\WINDOWS\\system32\\cmd.exe')
  assert.deepEqual(run.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(
    run.args[3],
    `""${cli}" "tab" "create" "--url" "http://127.0.0.1:42675/3dOisSmMgO2OvjGU/" "--json""`
  )
  assert.equal(run.options.windowsVerbatimArguments, true)
  assert.equal('shell' in run.options, false)
})

test('cmd.exe metacharacters are refused', () => {
  assert.throws(() => orcaInvocation('C:\\orca.cmd', ['tab', 'create', '--url', 'http://x/&calc']), /refusing/)
  assert.throws(() => orcaInvocation('C:\\orca.cmd', ['a"b']), /refusing/)
})
