import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { classifyToolError, createSpeedMeter, isRetryableDownloadError } from '../modules/binaryProgress.js'
import { createToolsGate, requiresTools } from '../modules/toolsGate.js'
import { assertToolStarts, resolveToolPathSetting } from '../modules/toolPaths.js'
import { describePhase, formatBytes, overallPercent } from '../public/shared/toolSetup.js'

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')

test('download speed is measured from the bytes of the last interval', () => {
  let now = 0
  const meter = createSpeedMeter({ intervalMs: 400, now: () => now })
  now = 100
  assert.equal(meter.add(1000), false)
  now = 500
  assert.equal(meter.add(1000), true)
  assert.equal(meter.bytes, 2000)
  assert.equal(meter.speed, 4000)
})

test('tool failures are grouped and only passing ones are tried again', () => {
  const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) })
  assert.equal(classifyToolError(fetchFailed), 'network')
  assert.equal(classifyToolError(Object.assign(new Error('write'), { code: 'ENOSPC' })), 'space')
  assert.equal(classifyToolError(Object.assign(new Error('spawn'), { code: 'EACCES' })), 'blocked')
  assert.equal(classifyToolError(new Error('SHA-256 mismatch')), 'corrupt')
  assert.equal(classifyToolError(new Error('something else')), 'other')
  assert.equal(isRetryableDownloadError(fetchFailed), true)
  assert.equal(isRetryableDownloadError(Object.assign(new Error('x'), { httpStatus: 503 })), true)
  assert.equal(isRetryableDownloadError(Object.assign(new Error('x'), { httpStatus: 404 })), false)
})

test('settings and sign-in stay available while tools are prepared', () => {
  for (const [method, url] of [['GET', '/binaries/status'], ['POST', '/binaries/retry'], ['POST', '/settings'], ['POST', '/auth/login'], ['GET', '/jobs'], ['POST', '/jobs/1/cancel']]) {
    assert.equal(requiresTools(method, url), false, `${method} ${url}`)
  }
  for (const [method, url] of [['POST', '/jobs'], ['POST', '/upload'], ['GET', '/youtube/search'], ['GET', '/binaries']]) {
    assert.equal(requiresTools(method, url), true, `${method} ${url}`)
  }
})

test('the gate refuses at once when tools are missing and waits for a plain update check', async (t) => {
  let status = { active: true, missing: ['ytdlp'] }
  let finish
  const startup = new Promise((resolve) => { finish = resolve })
  const app = express()
  app.use(createToolsGate({ getStatus: () => status, startup }))
  app.use((_req, res) => res.json({ ok: true }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`

  const refused = await fetch(`${base}/jobs`, { method: 'POST' })
  assert.equal(refused.status, 503)
  const { error } = await refused.json()
  assert.equal(error.code, 'TOOLS_NOT_READY')
  assert.equal((await fetch(`${base}/settings`)).status, 200)

  status = { active: true, missing: [] }
  const waiting = fetch(`${base}/jobs`, { method: 'POST' })
  setTimeout(() => { status = { active: false, missing: [] }; finish() }, 50)
  assert.equal((await waiting).status, 200)
})

test('a tool path can be the program, its folder or a quoted path', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gharmonize tool paths '))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const exe = process.platform === 'win32' ? '.exe' : ''
  const file = path.join(root, 'bin', `ffmpeg${exe}`)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, 'not a program')
  if (!exe) fs.chmodSync(file, 0o755)
  const stored = process.platform === 'win32' ? file.replace(/\\/g, '/') : file

  assert.equal(resolveToolPathSetting('', 'ffmpeg'), '')
  assert.equal(resolveToolPathSetting(`"${file}"`, 'ffmpeg'), stored)
  assert.equal(resolveToolPathSetting(path.dirname(file), 'ffmpeg'), stored)
  assert.equal(resolveToolPathSetting(root, 'ffmpeg'), stored, 'the bin folder inside is found too')
  assert.throws(() => resolveToolPathSetting(root, 'deno'), { code: 'TOOL_PATH_NOT_FOUND', tool: 'deno' })
  assert.throws(() => resolveToolPathSetting(file, 'deno'), { code: 'TOOL_PATH_INVALID' })

  await assert.rejects(assertToolStarts(path.join(root, `ffmpeg${exe}`), 'ffmpeg'), { code: 'TOOL_PATH_NOT_FOUND' })
  await assert.rejects(assertToolStarts(file, 'ffmpeg'), { code: 'TOOL_PATH_NOT_WORKING' })
})

test('the window describes progress, problems and the finished state', () => {
  assert.equal(describePhase(null), 'none')
  assert.equal(describePhase({ active: true, missing: [] }), 'progress')
  assert.equal(describePhase({ active: false, missing: ['deno'] }), 'problem')
  assert.equal(describePhase({ active: false, missing: [] }), 'none')
  assert.equal(describePhase({ active: false, missing: [] }, { hadMissing: true }), 'done')
  assert.equal(formatBytes(10 * 1024), '10 KB')
  assert.equal(formatBytes(84.25 * 1024 * 1024), '84.3 MB')
  const ready = { status: 'ready' }
  assert.equal(overallPercent({ tools: { ffmpeg: ready, mkvmerge: ready, ytdlp: { status: 'downloading', downloaded: 50, total: 100 }, deno: { status: 'idle' } } }), 60)
  assert.equal(overallPercent({ tools: { ffmpeg: ready, mkvmerge: ready, ytdlp: ready, deno: ready } }), 100)
})

test('every text of the setup window and the password reset exists in all languages', () => {
  const english = JSON.parse(read('public/lang/en.json'))
  const keys = Object.keys(english).filter((key) => /^(tools\.|player\.reset\.|errors\.TOOL)/.test(key))
  assert.ok(keys.length > 50)
  // Fixed keys used by the window must be among them.
  const used = [...read('public/shared/toolSetup.js').matchAll(/tr\('(tools\.[\w.]+)'/g)].map((match) => match[1])
  for (const state of ['waiting', 'checking', 'downloading', 'extracting', 'verifying', 'missing', 'ready']) used.push(`tools.state.${state}`)
  for (const kind of ['network', 'space', 'blocked', 'corrupt', 'path', 'other', 'disabled', 'unsupported']) used.push(`tools.error.${kind}`)
  for (const phase of ['progress', 'checking', 'problem', 'done']) used.push(`tools.title.${phase}`, `tools.lead.${phase}`)
  for (const key of used) assert.ok(keys.includes(key), key)
  for (const lang of ['tr', 'de', 'es', 'fr']) {
    const texts = JSON.parse(read(`public/lang/${lang}.json`))
    for (const key of [...keys, 'settings.savedToolPaths', 'settings.showTools', 'player.auth.forgot', 'player.error.RESET_HOME_ONLY']) assert.ok(texts[key], `${lang}: ${key}`)
  }
})
