import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import { DatabaseSync } from 'node:sqlite'
import { writeTrack, age, tmpDir, silentLogger } from './fixtures/playerAudio.mjs'
import { createPlayerGate } from '../modules/player/gate.js'
import { startPlayerService } from '../modules/player/service.js'

const DAY = 24 * 60 * 60 * 1000
const adminBridge = async () => ({ getSession: () => null, verifyPassword: (p) => p === 'GharmonizeAdmin1' })

async function songs(root, count = 4) {
  for (let i = 1; i <= count; i += 1) {
    const file = path.join(root, `Artist/Album/0${i}.mp3`)
    await writeTrack(file, { title: `Song ${i}`, artist: 'Artist', album: 'Album' })
    age(file)
  }
}

// A real gate around the real service, so a restore really restarts it.
async function start(t, { root = tmpDir('ghp-backup-'), env = {} } = {}) {
  const before = process.env.GHARMONIZE_PLAYER_ENABLED
  process.env.GHARMONIZE_PLAYER_ENABLED = '1'
  const gate = createPlayerGate({
    logger: silentLogger,
    loadService: async () => ({
      startPlayerService: ({ restart }) => startPlayerService({
        env, restart, logger: silentLogger, dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache'), defaultLibraryDir: path.join(root, 'outputs'),
        initialScanDelayMs: -1, backupDelayMs: -1, routerOptions: { adminBridge }, appUpdateOptions: { enabled: false },
        tailscaleProbe: { get: async () => ({}) }, listenerOptions: {}
      })
    })
  })
  await gate.sync()
  const app = express()
  app.use(express.json())
  app.use('/api/player', gate.middleware)
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/player`
  let token = null
  const call = async (method, url, body, headers = {}) => {
    const raw = Buffer.isBuffer(body)
    const res = await fetch(base + url, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw ? body : body ? JSON.stringify(body) : undefined
    })
    const buffer = Buffer.from(await res.arrayBuffer())
    let json = null
    try { json = JSON.parse(buffer.toString()) } catch {}
    return { status: res.status, body: json, buffer, headers: res.headers }
  }
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await gate.stop()
    if (before === undefined) delete process.env.GHARMONIZE_PLAYER_ENABLED
    else process.env.GHARMONIZE_PLAYER_ENABLED = before
    fs.rmSync(root, { recursive: true, force: true })
  })
  const login = async (username = 'admin', password = 'supersecret') => {
    token = null
    const res = await call('POST', '/auth/login', { username, password, client: 'device' })
    token = res.body.token
    return res
  }
  const restarted = async (service) => {
    for (let i = 0; i < 200 && (!gate.getService() || gate.getService() === service); i += 1) await new Promise((r) => setTimeout(r, 25))
    assert.notEqual(gate.getService(), service, 'the service restarted')
  }
  return { gate, call, login, root, restarted, service: () => gate.getService(), setToken: (v) => { token = v }, token: () => token }
}

async function setUp(app) {
  await app.call('POST', '/setup', { username: 'admin', password: 'supersecret', adminPassword: 'GharmonizeAdmin1' })
  await app.login()
}

test('a backup brings playlists, likes and history back and keeps devices signed in', async (t) => {
  const app = await start(t)
  await songs(path.join(app.root, 'outputs'))
  await setUp(app)
  await app.service().context.scanner.requestScan('all')
  const tracks = (await app.call('GET', '/tracks')).body.items
  assert.equal(tracks.length, 4)
  const list = (await app.call('POST', '/playlists', { name: 'Keep me' })).body
  await app.call('POST', `/playlists/${list.id}/tracks`, { trackIds: tracks.map((x) => x.id) })
  await app.call('PUT', `/favorites/track/${tracks[0].id}`)
  await app.call('POST', '/history', { trackId: tracks[0].id, playedMs: 200_000, completed: true })
  const oldPhone = app.token()

  const made = await app.call('POST', '/admin/backups')
  assert.equal(made.status, 201)
  assert.equal(made.body.kind, 'manual')
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(app.root, 'data/backups', made.body.name)).mode & 0o777, 0o600)

  // Afterwards: the list is deleted, one device is signed out, another signs in.
  await app.call('DELETE', `/playlists/${list.id}`)
  await app.login()
  const newPhone = app.token()
  const devices = (await app.call('GET', '/me')).body
  const old = devices.devices.find((d) => d.id !== devices.currentDeviceId)
  await app.call('DELETE', `/me/devices/${old.id}`)

  const before = app.service()
  const info = await app.call('GET', `/admin/backups/${made.body.name}`)
  assert.deepEqual([info.body.users, info.body.playlists, info.body.tracks, info.body.plays], [1, 1, 4, 1])
  const restore = await app.call('POST', `/admin/backups/${made.body.name}/restore`)
  assert.equal(restore.status, 202)
  await app.restarted(before)

  const back = (await app.call('GET', `/playlists/${list.id}`)).body
  assert.equal(back.name, 'Keep me')
  assert.equal(back.tracks.length, 4)
  assert.equal(app.token(), newPhone, 'the device that asked is still signed in')
  app.setToken(oldPhone)
  assert.equal((await app.call('GET', '/me')).status, 401, 'a signed-out device stays signed out')
  app.setToken(newPhone)
  const kinds = (await app.call('GET', '/admin/backups')).body.items.map((b) => b.kind)
  assert.deepEqual(kinds.sort(), ['before-restore', 'manual'])
  assert.deepEqual(fs.readdirSync(path.join(app.root, 'data')).filter((f) => f.startsWith('restore-')), [])
})

test('a downloaded backup restores on another computer and survives a missing music folder', async (t) => {
  const first = await start(t)
  const music = path.join(first.root, 'music')
  await songs(music)
  await setUp(first)
  const lib = (await first.call('POST', '/admin/libraries', { name: 'Music', path: music })).body
  await first.service().context.scanner.requestScan('all')
  const tracks = (await first.call('GET', '/tracks')).body.items
  const list = (await first.call('POST', '/playlists', { name: 'Travels' })).body
  await first.call('POST', `/playlists/${list.id}/tracks`, { trackIds: tracks.map((x) => x.id) })
  const made = (await first.call('POST', '/admin/backups')).body
  const file = await first.call('GET', `/admin/backups/${made.name}/file`)
  assert.match(file.headers.get('content-disposition'), /attachment/)
  await first.gate.stop()
  // The new computer has the music somewhere else; the old path is an empty folder.
  const moved = path.join(first.root, 'elsewhere')
  fs.renameSync(music, moved)
  fs.mkdirSync(music)

  const second = await start(t)
  await second.call('POST', '/setup', { username: 'newadmin', password: 'supersecret', adminPassword: 'GharmonizeAdmin1' })
  await second.login('newadmin')
  const sent = await second.call('POST', '/admin/backups/upload', file.buffer, { 'content-type': 'application/octet-stream' })
  assert.equal(sent.status, 201)
  assert.equal(sent.body.tracks, 4)
  const before = second.service()
  await second.call('POST', `/admin/backups/${sent.body.name}/restore`)
  await second.restarted(before)
  assert.equal((await second.call('GET', '/me')).status, 401, 'accounts are the ones in the backup')
  await second.login()

  const scan = () => second.service().context.scanner.requestScan('all')
  await scan()
  const kept = (await second.call('GET', '/admin/libraries')).body.items.find((l) => l.id === lib.id)
  assert.equal(kept.lastScanStatus, 'offline')
  assert.equal(kept.lastScanError, 'EMPTY_FOLDER')
  assert.equal((await second.call('GET', `/playlists/${list.id}`)).body.tracks.length, 4, 'songs were not dropped')

  const wrong = await second.call('PATCH', `/admin/libraries/${lib.id}`, { path: path.join(second.root, 'outputs') })
  assert.equal(wrong.status, 409)
  const right = await second.call('PATCH', `/admin/libraries/${lib.id}`, { path: moved })
  assert.equal(right.status, 200)
  await scan()
  const now = (await second.call('GET', `/playlists/${list.id}`)).body.tracks
  assert.deepEqual(now.map((x) => x.id), tracks.map((x) => x.id))
  assert.equal((await second.call('GET', `/stream/${now[0].id}`)).status, 200)
})

test('songs leave the index when some files go, but a folder that is suddenly empty needs a person', async (t) => {
  const app = await start(t)
  const outputs = path.join(app.root, 'outputs')
  await songs(outputs)
  await setUp(app)
  const { scanner } = app.service().context
  await scanner.requestScan('all')
  fs.rmSync(path.join(outputs, 'Artist/Album/01.mp3'))
  await scanner.requestScan('all')
  assert.equal((await app.call('GET', '/tracks')).body.items.length, 3)
  fs.rmSync(path.join(outputs, 'Artist'), { recursive: true })
  await scanner.requestScan('all')
  assert.equal((await app.call('GET', '/tracks')).body.items.length, 3)
  const lib = (await app.call('GET', '/admin/libraries')).body.items[0]
  await app.call('POST', '/admin/scan', { libraryId: lib.id })
  await scanner.requestScan('all')
  assert.equal((await app.call('GET', '/tracks')).body.items.length, 0)
})

test('files that are not a player backup are refused and nothing is left behind', async (t) => {
  const app = await start(t)
  await setUp(app)
  const upload = (buffer) => app.call('POST', '/admin/backups/upload', buffer, { 'content-type': 'application/octet-stream' })
  const make = (name, sql) => {
    const file = path.join(app.root, name)
    const db = new DatabaseSync(file)
    db.exec(sql)
    db.close()
    return fs.readFileSync(file)
  }
  assert.equal((await upload(Buffer.from('not a database at all'))).body.error.code, 'BACKUP_INVALID')
  assert.equal((await upload(make('other.db', 'CREATE TABLE notes (id INTEGER)'))).body.error.code, 'BACKUP_INVALID')
  assert.equal((await upload(make('newer.db', 'PRAGMA user_version = 9999'))).body.error.code, 'BACKUP_TOO_NEW')

  const good = (await app.call('POST', '/admin/backups')).body
  const file = path.join(app.root, 'data/backups', good.name)
  const tampered = path.join(app.root, 'tampered.db')
  fs.copyFileSync(file, tampered)
  const db = new DatabaseSync(tampered)
  db.exec("CREATE TRIGGER evil AFTER UPDATE ON tokens BEGIN UPDATE users SET role = 'admin'; END")
  db.close()
  assert.equal((await upload(fs.readFileSync(tampered))).body.error.code, 'BACKUP_INVALID')
  const damaged = fs.readFileSync(file)
  damaged.fill(0xff, 4096, 40960)
  assert.equal((await upload(damaged)).status, 422)

  assert.deepEqual(fs.readdirSync(path.join(app.root, 'data/backups')), [good.name])
  for (const name of ['..%2Fplayer.db', 'player.db', 'nope']) assert.equal((await app.call('GET', `/admin/backups/${name}/file`)).status, 404)
  assert.equal((await app.call('GET', '/me')).status, 200, 'the player keeps running')

  await app.call('POST', '/admin/users', { username: 'ayse', password: 'supersecret2' })
  await app.login('ayse', 'supersecret2')
  assert.equal((await app.call('GET', '/admin/backups')).status, 403)
  assert.equal((await app.call('POST', `/admin/backups/${good.name}/restore`)).status, 403)
})

test('a live database file copied by hand (WAL mode) can be uploaded too', async (t) => {
  const app = await start(t)
  await setUp(app)
  app.service().context.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const res = await app.call('POST', '/admin/backups/upload', fs.readFileSync(path.join(app.root, 'data/player.db')), { 'content-type': 'application/octet-stream' })
  assert.equal(res.status, 201)
  assert.equal(res.body.users, 1)
})

test('automatic backups run once a day, keep the newest ones and can be switched off', async (t) => {
  const { createBackups } = await import('../modules/player/backup.js')
  const { openPlayerDatabase } = await import('../modules/player/db.js')
  const root = tmpDir('ghp-backup-auto-')
  const db = await openPlayerDatabase(root)
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }) })
  let time = Date.UTC(2026, 0, 1)
  const config = { backupKeep: 3 }
  const backups = createBackups({ db, dataDir: root, getConfig: () => config, now: () => time, logger: silentLogger })
  assert.equal(backups.create('manual').createdAt, time)
  for (let i = 0; i < 6; i += 1) {
    time += DAY
    assert.ok(backups.runDue())
    time += 60_000
    assert.equal(backups.runDue(), null, 'not twice a day')
  }
  assert.equal(backups.list().filter((b) => b.kind === 'auto').length, 3)
  assert.equal(backups.list().filter((b) => b.kind === 'manual').length, 1, 'manual backups are never pruned')
  config.backupKeep = 0
  time += 2 * DAY
  assert.equal(backups.runDue(), null)
  assert.equal(backups.list().length, 4)
})

test('a restored copy that cannot be opened gives the previous data back', async (t) => {
  const { openRestoredDatabase } = await import('../modules/player/backup.js')
  const { openPlayerDatabase, setSetting, getSetting } = await import('../modules/player/db.js')
  const root = tmpDir('ghp-backup-broken-')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const db = await openPlayerDatabase(root)
  setSetting(db, 'mark', 'mine')
  db.close()
  fs.writeFileSync(path.join(root, 'restore-pending.db'), 'garbage'.repeat(1000))
  const again = await openRestoredDatabase(root, { logger: silentLogger })
  assert.equal(getSetting(again, 'mark'), 'mine')
  again.close()
  assert.equal(fs.existsSync(path.join(root, 'restore-pending.db')), false)
})
