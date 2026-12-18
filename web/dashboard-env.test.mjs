import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { readDashboardEnv, updateDashboardEnv } from './dashboard-env.mjs'

function fixture(t, contents) {
    const root = mkdtempSync(join(tmpdir(), 'household 临时配置-'))
    t.after(() => rmSync(root, { force: true, recursive: true }))
    const file = join(root, 'sample.env')
    if (contents !== undefined) writeFileSync(file, contents)
    return file
}

function assertPrivate(file) {
    if (process.platform !== 'win32') return assert.equal(statSync(file).mode & 0o777, 0o600)
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        $security = [IO.File]::GetAccessControl($env:TEST_DASHBOARD_FILE)
        $rules = $security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if (!$security.AreAccessRulesProtected -or $rules.Count -ne 1 -or
            $rules[0].IdentityReference -ne [Security.Principal.WindowsIdentity]::GetCurrent().User -or
            $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') {
            throw 'Expected a private file'
        }
    `], { windowsHide: true, env: { ...process.env, TEST_DASHBOARD_FILE: file } })
}

test('first save is private, reads back, supports empty keys and preserves permissions on replacement', t => {
    const file = join(dirname(fixture(t)), 'new', 'sample.env')
    const empty = readDashboardEnv(file)
    assert.deepEqual(empty.values, {})
    assert.equal(existsSync(file), false)
    const first = updateDashboardEnv(file, empty.revision, { SECRET: 'demo#=key', EXTRA: '' })
    assert.deepEqual(first.values, { SECRET: 'demo#=key', EXTRA: '' })
    assert.doesNotMatch(first.revision, /demo|SECRET/)
    assertPrivate(file)
    const saved = updateDashboardEnv(file, first.revision, { SECRET: 'changed', EXTRA: null })
    assert.deepEqual(saved.values, { SECRET: 'changed' })
    assert.deepEqual(saved, readDashboardEnv(file))
    assert.notEqual(saved.revision, first.revision)
    assertPrivate(file)
    assert.deepEqual(readdirSync(dirname(file)), ['sample.env'])
})

test('editing preserves comments, BOM, CRLF, exports, unrelated multiline values and no final newline', t => {
    const original = [
        '\uFEFF# 设置',
        'OTHER="multiline',
        'KEY=inside',
        '# third"',
        "  export KEY = 'old'  # current",
        'OLD=remove # retained comment',
        'EMPTY=',
        'QUOTED="unchanged"',
    ].join('\r\n')
    const file = fixture(t, original)
    const current = readDashboardEnv(file)
    const result = updateDashboardEnv(file, current.revision, {
        KEY: 'new #=', OLD: null, EMPTY: 'one', QUOTED: 'unchanged', END: 'hello',
    })
    assert.equal(readFileSync(file, 'utf8'), original
        .replace("'old'", "'new #='").replace('OLD=remove ', '').replace('EMPTY=', 'EMPTY=one') + '\r\nEND=hello')
    assert.equal(result.values.OTHER, current.values.OTHER)
    assert.equal(result.values.KEY, 'new #=')
    assert.equal(result.values.END, 'hello')
})

test('a BOM next to the first variable remains readable by the Node launcher', t => {
    const file = fixture(t, '\uFEFFFIRST=aaa\nSECOND=bbb\n')
    const first = readDashboardEnv(file)
    assert.equal(first.values.FIRST, 'aaa')
    updateDashboardEnv(file, first.revision, { FIRST: 'edited' })
    assert.equal(readFileSync(file, 'utf8'), '\uFEFF\nFIRST=edited\nSECOND=bbb\n')
    const output = execFileSync(process.execPath, ['--env-file=' + file, '-p', 'process.env.FIRST'], {
        encoding: 'utf8', windowsHide: true, env: { SystemRoot: process.env.SystemRoot },
    })
    assert.equal(output.trim(), 'edited')
})

test('quoted values round-trip without interpreting literal backslashes or shell punctuation', t => {
    const file = fixture(t, 'EXAMPLE="apple"\nREMOVE="one\ntwo"\n')
    const values = {
        EXAMPLE: 'ab#=cd\\n', BLANKS: '  示例  ', DOUBLE: "it's #1", BACKTICK: `"☃' #1`,
        START: '"hello', RAW: 'abcd\'"`()', LITERAL: '$HOME; $(echo ignore)',
    }
    const result = updateDashboardEnv(file, readDashboardEnv(file).revision, { ...values, REMOVE: null })
    assert.deepEqual(result.values, values)
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, Object.keys(values).length)
})

test('invalid names, newlines, ambiguous values and duplicate target assignments cannot overwrite data', t => {
    const file = fixture(t, 'X=first\nexport X=second\nY=ok\nsmall=no\n')
    const original = readFileSync(file, 'utf8')
    const { revision } = readDashboardEnv(file)
    for (const changes of [
        { X: 'demoSecret' }, { SMALL: 'demoSecret' }, { 'Y\nBAD': 'demoSecret' }, { Y: {} },
        { Y: 'demoSecret\nEXTRA=1' }, { Y: 'demoSecret\rEXTRA=1' }, { Y: '\0' }, { Y: '#\'"`demoSecret' },
    ]) {
        assert.throws(() => updateDashboardEnv(file, revision, changes), error => {
            assert.doesNotMatch(error.message, /demoSecret|first|second|sample\.env/)
            return true
        })
    }
    assert.equal(readFileSync(file, 'utf8'), original)
})

test('stale edits and file creation races fail closed, leaving the latest file intact', t => {
    const file = fixture(t)
    const initial = readDashboardEnv(file)
    writeFileSync(file, 'KEY=outside\n')
    assert.throws(() => updateDashboardEnv(file, initial.revision, { KEY: 'changed' }), /重新打开/)
    const latest = readDashboardEnv(file)
    assert.deepEqual(updateDashboardEnv(file, latest.revision, { KEY: 'outside' }), latest)
    writeFileSync(file + '.saving', 'in progress')
    assert.throws(() => updateDashboardEnv(file, latest.revision, { KEY: 'changed' }), /无法保存/)
    assert.equal(readFileSync(file, 'utf8'), 'KEY=outside\n')
    assert.equal(readFileSync(file + '.saving', 'utf8'), 'in progress')
    writeFileSync(file, Buffer.from([0xff, 0xfe, 0, 1]))
    assert.throws(() => readDashboardEnv(file), /UTF-8/)
})
