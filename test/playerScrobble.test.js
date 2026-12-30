import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import express from 'express'
import { tmpDir, silentLogger } from './fixtures/playerAudio.mjs'
import { startPlayerService } from '../modules/player/service.js'
import { openPlayerDatabase } from '../modules/player/db.js'
import { createScrobbler, countsAsScrobble, lastfmSignature } from '../modules/player/scrobble.js'

const KEY = 'a'.repeat(32)
const SECRET = 'b'.repeat(32)

// Both services in memory. `down` makes them unreachable, `refuse` drops the
// sign-ins, songs called "Bozuk" are not accepted.
function fakeServices() {
  const state = { calls: [], listens: [], scrobbles: [], down: false, refuse: false, approved: false }
  const json = (status, body) => new Response(JSON.stringify(body), { status })
  state.fetch = async (url, options) => {
    state.calls.push(url)
    if (state.down) throw new Error('offline')
    if (url.startsWith('https://api.listenbrainz.org/1/')) {
      const token = options.headers.Authorization
      if (url.endsWith('/validate-token')) return json(200, token === 'Token good-token' ? { valid: true, user_name: 'ali_lb' } : { valid: false, code: 200 })
      if (state.refuse) return json(401, { error: 'Invalid authorization token.' })
      const body = JSON.parse(options.body)
      if (body.payload.some((x) => x.track_metadata.track_name === 'Bozuk')) return json(400, { error: 'bad' })
      assert.equal(body.listen_type, body.payload.length === 1 ? 'single' : 'import')
      state.listens.push(...body.payload)
      return json(200, { status: 'ok' })
    }
    assert.equal(url, 'https://ws.audioscrobbler.com/2.0/')
    const p = Object.fromEntries(new URLSearchParams(options.body))
    const { api_sig: sig, ...rest } = p
    if (p.api_key !== KEY) return json(403, { error: 10, message: 'Invalid API key' })
    if (sig !== lastfmSignature(rest, SECRET)) return json(403, { error: 13, message: 'Invalid method signature supplied' })
    if (p.method === 'auth.getToken') return json(200, { token: 'request-token' })
    if (p.method === 'auth.getSession') return state.approved ? json(200, { session: { name: 'ali_fm', key: 'session-key' } }) : json(403, { error: 14, message: 'Unauthorized Token' })
    if (state.refuse) return json(403, { error: 9, message: 'Invalid session key' })
    assert.equal(p.sk, 'session-key')
    for (let i = 0; p[`track[${i}]`]; i += 1) state.scrobbles.push({ artist: p[`artist[${i}]`], track: p[`track[${i}]`], album: p[`album[${i}]`], at: Number(p[`timestamp[${i}]`]) })
    return json(200, { scrobbles: {} })
  }
  return state
}

async function setup(t) {
  const dir = tmpDir('ghp-scrobble-')
  const db = await openPlayerDatabase(dir)
  db.exec(`INSERT INTO users (id, username, display_name, password_hash, role, created_at, updated_at) VALUES (1, 'ali', 'Ali', 'x', 'user', 1, 1), (2, 'veli', 'Veli', 'x', 'user', 1, 1);
    INSERT INTO libraries (id, name, path, created_at) VALUES (1, 'L', '/x', 1)`)
  const add = (id, title, artist, duration, album = 'Albüm') => db.prepare('INSERT INTO tracks (id, library_id, rel_path, size, mtime_ms, title, artist_name, album_title, duration, added_at, updated_at) VALUES (?, 1, ?, 1, 1, ?, ?, ?, ?, 1, 1)').run(id, `${id}.mp3`, title, artist, album, duration)
  add(1, 'Gülpembe', 'Barış Manço', 200)
  add(2, 'Ortak', 'Sezen Aksu, Tarkan', 200)
  add(3, 'Kısa', 'X', 20)
  add(4, 'Bozuk', 'X', 100)
  const state = fakeServices()
  const config = { scrobblingEnabled: true }
  const clock = { now: 1_800_000_000_000 }
  const make = () => createScrobbler({ db, getConfig: () => config, logger: silentLogger, fetchImpl: state.fetch, now: () => clock.now, delayMs: 3_600_000 })
  const scrobbler = make()
  t.after(async () => { await scrobbler.stop(); db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const waiting = () => db.prepare('SELECT COUNT(*) AS n FROM scrobble_queue').get().n
  return { db, state, config, clock, scrobbler, make, waiting }
}

test('a listen counts from half of the song or four minutes, over 30 seconds', () => {
  assert.equal(countsAsScrobble(200, 99_999), false)
  assert.equal(countsAsScrobble(200, 100_000), true)
  assert.equal(countsAsScrobble(1200, 240_000), true)
  assert.equal(countsAsScrobble(30, 30_000), false)
  assert.equal(countsAsScrobble(null, 300_000), false)
  assert.equal(lastfmSignature({ b: 'ü', a: '1', format: 'json' }, 's'), crypto.createHash('md5').update('a1büs').digest('hex'))
})

test('switched off: nothing is stored, sent or connected', async (t) => {
  const { state, config, scrobbler, waiting } = await setup(t)
  await scrobbler.connectListenBrainz(1, 'good-token')
  config.scrobblingEnabled = false
  state.calls.length = 0
  assert.equal(scrobbler.record(1, 1, 150_000), 0)
  assert.deepEqual(scrobbler.status(1), { enabled: false, services: [] })
  await assert.rejects(scrobbler.connectListenBrainz(1, 'good-token'), { code: 'SCROBBLE_OFF' })
  await scrobbler.flush()
  assert.deepEqual([waiting(), state.calls.length], [0, 0])
})

test('ListenBrainz: songs wait while it is unreachable and arrive once', async (t) => {
  const { state, clock, scrobbler, waiting } = await setup(t)
  await assert.rejects(scrobbler.connectListenBrainz(1, 'wrong-token'), { code: 'SCROBBLE_TOKEN_INVALID' })
  const s = await scrobbler.connectListenBrainz(1, ' good-token ')
  assert.deepEqual([s.services[0].connected, s.services[0].username], [true, 'ali_lb'])
  assert.equal(JSON.stringify(s).includes('good-token'), false)

  state.down = true
  assert.equal(scrobbler.record(1, 1, 150_000), 1)
  clock.now += 60_000
  scrobbler.record(1, 4, 90_000)
  clock.now += 60_000
  scrobbler.record(1, 2, 200_000)
  assert.equal(scrobbler.record(1, 1, 5_000), 0, 'skipped')
  assert.equal(scrobbler.record(1, 3, 20_000), 0, 'too short')
  assert.equal(scrobbler.record(2, 1, 150_000), 0, 'another user')
  await scrobbler.flush()
  assert.equal(waiting(), 3)
  assert.equal(scrobbler.status(1).services[0].waiting, 3)
  state.down = false
  await scrobbler.flush()
  await scrobbler.flush()
  assert.equal(waiting(), 0)
  assert.deepEqual(state.listens.map((x) => x.track_metadata.track_name), ['Gülpembe', 'Ortak'], 'the refused song does not hold up the others')
  assert.equal(state.listens[0].listened_at, 1_800_000_000 - 150)
  assert.equal(state.listens[1].track_metadata.artist_name, 'Sezen Aksu, Tarkan')
  assert.equal(state.listens[0].track_metadata.release_name, 'Albüm')
})

test('a refused sign-in stops sending until the user connects again', async (t) => {
  const { state, clock, scrobbler, waiting } = await setup(t)
  await scrobbler.connectListenBrainz(1, 'good-token')
  scrobbler.record(1, 1, 150_000)
  state.refuse = true
  await scrobbler.flush()
  assert.equal(scrobbler.status(1).services[0].error, 'AUTH')
  const calls = state.calls.length
  await scrobbler.flush()
  assert.equal(state.calls.length, calls)
  state.refuse = false
  await scrobbler.connectListenBrainz(1, 'good-token')
  await scrobbler.flush()
  assert.equal(state.listens.length, 1)

  scrobbler.record(1, 1, 150_000)
  clock.now += 20 * 24 * 60 * 60 * 1000
  await scrobbler.flush()
  assert.equal(state.listens.length, 1, 'too old to send')
  scrobbler.record(1, 1, 150_000)
  assert.equal(scrobbler.disconnect(1, 'listenbrainz').services[0].connected, false)
  assert.equal(waiting(), 0)
})

test('Last.fm: key of the server, approval by the user, first artist only', async (t) => {
  const { state, scrobbler } = await setup(t)
  assert.equal(scrobbler.status(1).services[1].available, false)
  await assert.rejects(scrobbler.startLastfm(1), { code: 'LASTFM_NOT_SET_UP' })
  await assert.rejects(scrobbler.setLastfmKey({ apiKey: 'x', secret: SECRET }), { code: 'LASTFM_KEY_INVALID' })
  await assert.rejects(scrobbler.setLastfmKey({ apiKey: KEY, secret: 'c'.repeat(32) }), { code: 'LASTFM_KEY_INVALID' })
  assert.deepEqual(await scrobbler.setLastfmKey({ apiKey: KEY, secret: SECRET }), { apiKey: KEY, hasSecret: true })
  await assert.rejects(scrobbler.finishLastfm(1), { code: 'LASTFM_NOT_APPROVED' })
  assert.equal((await scrobbler.startLastfm(1)).url, `https://www.last.fm/api/auth/?api_key=${KEY}&token=request-token`)
  await assert.rejects(scrobbler.finishLastfm(1), { code: 'LASTFM_NOT_APPROVED' })
  state.approved = true
  assert.equal((await scrobbler.finishLastfm(1)).services[1].username, 'ali_fm')
  scrobbler.record(1, 2, 100_000)
  scrobbler.record(1, 1, 100_000)
  await scrobbler.flush()
  assert.deepEqual(state.scrobbles.map((s) => [s.artist, s.track, s.album]), [['Sezen Aksu', 'Ortak', 'Albüm'], ['Barış Manço', 'Gülpembe', 'Albüm']])
  assert.deepEqual(await scrobbler.setLastfmKey({}), { apiKey: '', hasSecret: false })
})

test('over HTTP: the switch, the account and a play of the app', async (t) => {
  const root = tmpDir('ghp-scrobble-http-')
  const state = fakeServices()
  const library = path.join(root, 'outputs')
  fs.mkdirSync(library)
  const service = await startPlayerService({
    env: {}, logger: silentLogger, dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache'), defaultLibraryDir: library,
    initialScanDelayMs: -1, backupDelayMs: -1, appUpdateOptions: { enabled: false }, tailscaleProbe: { get: async () => ({}) }, scrobbleOptions: { fetchImpl: state.fetch, delayMs: 5 }
  })
  const app = express()
  app.use(express.json())
  app.use('/api/player', service.router)
  const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(async () => { await new Promise((r) => { server.close(r); server.closeAllConnections() }); await service.stop(); fs.rmSync(root, { recursive: true, force: true }) })
  service.context.auth.createUser({ username: 'admin', password: 'supersecret', role: 'admin' })
  service.context.auth.createUser({ username: 'ali', password: 'supersecret', libraryAccess: 'all' })
  const { db } = service.context
  const lib = db.prepare('SELECT id FROM libraries LIMIT 1').get().id
  db.prepare('INSERT INTO tracks (id, library_id, rel_path, size, mtime_ms, title, artist_name, album_title, duration, added_at, updated_at) VALUES (9, ?, ?, 1, 1, ?, ?, ?, 200, 1, 1)').run(lib, 'a.mp3', 'Gülümse', 'Sezen Aksu', 'Gülümse')
  const base = `http://127.0.0.1:${server.address().port}/api/player`
  const login = async (username) => {
    const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'supersecret', client: 'device' }) })
    const authorization = `Bearer ${(await r.json()).token}`
    return async (method, url, body) => { const x = await fetch(base + url, { method, headers: { authorization, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: x.status, body: await x.json().catch(() => null) } }
  }
  const admin = await login('admin')
  const ali = await login('ali')
  assert.deepEqual((await ali('GET', '/scrobble')).body, { enabled: false, services: [] })
  assert.equal((await ali('PUT', '/scrobble/listenbrainz', { token: 'good-token' })).status, 409)
  assert.equal((await ali('PUT', '/admin/lastfm', { apiKey: KEY, secret: SECRET })).status, 403)
  await admin('PATCH', '/admin/config', { scrobblingEnabled: true })
  await admin('PUT', '/admin/lastfm', { apiKey: KEY, secret: SECRET })
  const config = (await admin('GET', '/admin/config')).body
  assert.deepEqual(config.lastfm, { apiKey: KEY, hasSecret: true })
  assert.equal(JSON.stringify(config).includes(SECRET), false)
  assert.equal((await ali('PUT', '/scrobble/listenbrainz', { token: 'good-token' })).body.services[0].username, 'ali_lb')
  assert.equal((await ali('POST', '/history', { trackId: 9, playedMs: 120_000, completed: false })).body.counted, true)
  for (let i = 0; i < 100 && !state.listens.length; i += 1) await new Promise((r) => setTimeout(r, 10))
  assert.equal(state.listens[0].track_metadata.track_name, 'Gülümse')
  assert.equal((await ali('POST', '/history', { trackId: 9999, playedMs: 120_000 })).status, 404)
})
