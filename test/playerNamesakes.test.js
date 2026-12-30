// Artists who share a name: separated by record label, in the library, online
// and in the new-release watch.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import { startPlayerService } from '../modules/player/service.js'
import { createPlayerRouter } from '../modules/player/router.js'
import { labelFromCopyright, labelKey, releaseKey } from '../modules/player/namesakes.js'
import { guessNamesakes, placeNamesake } from '../modules/player/namesakeGuess.js'
import { writeTrack, tmpDir, silentLogger } from './fixtures/playerAudio.mjs'

const NAME = 'Ali Baran'
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
const album = (id, title, days, profile = '500') => ({
  provider: 'deezer', kind: 'album', id: String(id), title, artist: '', year: 2026, releaseDate: daysAgo(days), recordType: 'single', trackCount: 1,
  url: `https://www.deezer.com/album/${id}`, providerIds: { deezerArtist: profile }
})
const song = (id, title, albumId) => ({ provider: 'deezer', kind: 'track', id: String(id), title, artist: NAME, url: `https://www.deezer.com/track/${id}`, providerIds: { deezerAlbum: String(albumId), deezerArtist: '500' } })

function fakeDeezer() {
  const deezer = {
    name: 'deezer',
    available: () => true,
    labels: { 1: 'Irdas Production', 2: 'Baran Müzik', 3: 'İrdas Production', 4: 'Ses Plak' },
    // One profile for two artists, as the store has it.
    albums: { 500: [album(1, 'Alaca Koyun', 400), album(2, 'Serhildan', 300), album(3, 'Bekleniyorsun', 200), album(4, 'Evina Me', 900)], 600: [album(9, 'Bambaşka', 100, '600')] },
    async findArtistIds(name) { return name === NAME ? ['500', '600'] : [] },
    async findArtistId(name) { return (await deezer.findArtistIds(name))[0] || null },
    async artist(id) { return deezer.albums[id] ? { provider: 'deezer', kind: 'artist', id, title: NAME, artist: NAME, fans: 3777, artworkUrl: 'https://e-cdns-images.dzcdn.net/x.jpg', url: `https://www.deezer.com/artist/${id}` } : null },
    async artistTop(id) { return id === '500' ? [song(11, 'Alaca Koyun', 1), song(12, 'Serhildan', 2), song(13, 'Bekleniyorsun', 3)] : [] },
    async artistRelated() { return [] },
    async artistAlbums(id) { return deezer.albums[id] || [] },
    async albumInfo(id) {
      if (deezer.labelsDown) throw new Error('down')
      return { label: deezer.labels[id] || '', songs: [], people: [NAME], genres: [] }
    },
    async album(id) {
      const a = Object.values(deezer.albums).flat().find((x) => x.id === id)
      return a ? { album: { ...a, artist: NAME }, tracks: [song(`${id}0`, a.title, id)] } : null
    }
  }
  return deezer
}

async function setup(t) {
  const root = tmpDir('namesakes')
  const lib = path.join(root, 'music')
  await writeTrack(path.join(lib, 'a.mp3'), { title: 'Alaca Koyun', artist: NAME, album: 'Alaca Koyun', label: 'Irdas Production' })
  await writeTrack(path.join(lib, 'b.mp3'), { title: 'Serhildan', artist: NAME, album: 'Serhildan', copyright: '℗ 2026 Baran Müzik' })
  await writeTrack(path.join(lib, 'c.mp3'), { title: 'Bawer Nakî', artist: `${NAME}, Misafir`, album: 'Bawer Nakî', label: 'Baran Müzik' })
  const deezer = fakeDeezer()
  const downloads = []
  const core = {
    inspect: async (url) => ({ provider: 'deezer', url, isPlaylist: true }),
    createAndEnqueue: ({ url }) => { downloads.push(url); return new Promise(() => {}) },
    getJob: async () => null, cancel: async () => {}, cleanupJob: async () => false
  }
  const off = { available: () => false }
  const service = await startPlayerService({
    env: {}, logger: silentLogger, dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache'), defaultLibraryDir: lib, initialScanDelayMs: -1,
    core, discoverySources: { deezer, youtube: { name: 'youtube', ...off }, spotify: { name: 'spotify', ...off }, apple: { name: 'apple', ...off } }
  })
  const app = express()
  app.use(express.json())
  app.use('/api/player', createPlayerRouter(service.context, { adminBridge: () => ({ getSession: () => false, verifyPassword: (pw) => pw === 'GharmonizeAdmin1' }), getMode: () => 'off' }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(async () => { server.close(); await service.stop(); fs.rmSync(root, { recursive: true, force: true }) })
  let token = null
  const call = async (method, url, body, as = token) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/player${url}`, {
      method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(as ? { authorization: `Bearer ${as}` } : {}) }, body: body ? JSON.stringify(body) : undefined
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  await call('POST', '/setup', { username: 'admin', password: 'supersecret', adminPassword: 'GharmonizeAdmin1' })
  token = (await call('POST', '/auth/login', { username: 'admin', password: 'supersecret', client: 'device' })).body.token
  await service.context.scanner.requestScan('all')
  const db = service.context.db
  const first = db.prepare("SELECT id FROM artists WHERE name_key = 'ali baran'").get().id
  const split = async () => {
    const res = await call('PUT', `/artists/${first}/namesakes`, {
      artists: [{ ref: 'a', id: first, note: 'Karadeniz' }, { ref: 'b', note: 'Dersim', photo: false }],
      labels: { 'irdas production': 'a', 'baran muzik': 'b', 'ses plak': 'b' }
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return res.body.artists.find((a) => a.id !== first).id
  }
  const titles = async (id) => (await call('GET', `/artists/${id}`)).body.albums.map((a) => a.title).sort()
  return { call, db, service, deezer, downloads, first, split, titles, lib }
}

test('units: label of a ℗ notice, label and release keys', () => {
  assert.equal(labelFromCopyright('℗ 2026 Baran Müzik'), 'Baran Müzik')
  assert.equal(labelFromCopyright('© 2025 X ℗ 2026 Irdas Production under exclusive license to Y'), 'Irdas Production')
  assert.equal(labelFromCopyright(''), '')
  assert.equal(labelKey('İrdas Production'), labelKey('Irdas Production'))
  assert.equal(releaseKey('Baran Müzik', 'Serhildan'), 'baran muzik|serhildan')
})

test('describe groups the songs and releases of a name by record label', async (t) => {
  const { call, first } = await setup(t)
  const r = await call('GET', `/artists/${first}/namesakes?release=2`)
  assert.equal(r.status, 200)
  assert.equal(r.body.split, false)
  assert.equal(r.body.pending, 0)
  const group = (key) => r.body.groups.find((g) => g.key === key)
  assert.deepEqual(group('irdas production').releases.map((x) => x.title).sort(), ['Alaca Koyun', 'Bekleniyorsun'])
  assert.deepEqual(group('baran muzik').releases.map((x) => [x.title, x.library]).sort(), [['Bawer Nakî', true], ['Serhildan', true]])
  assert.deepEqual(r.body.focus, { label: 'baran muzik', release: 'baran muzik|serhildan' })
})

test('after the split each artist has their own songs, also after a full rescan', async (t) => {
  const { call, first, split, titles, service, db, lib } = await setup(t)
  await call('PUT', `/favorites/artist/${first}`)
  const other = await split()
  assert.deepEqual(await titles(first), ['Alaca Koyun'])
  assert.deepEqual(await titles(other), ['Bawer Nakî', 'Serhildan'])
  const page = (await call('GET', `/artists/${other}`)).body
  assert.equal(page.note, 'Dersim')
  assert.deepEqual(page.namesakes.map((a) => a.note), ['Karadeniz'])
  assert.equal(page.favorite, false)
  assert.equal((await call('GET', `/artists/${first}`)).body.favorite, true, 'the follow stays with the first artist')

  // A new song of a known label goes to the right artist by itself.
  await writeTrack(path.join(lib, 'd.mp3'), { title: 'Têla Temburê', artist: NAME, album: 'Têla Temburê', copyright: '℗ 2026 Baran Müzik' })
  await service.context.scanner.requestScan('all', { force: true })
  assert.deepEqual(await titles(first), ['Alaca Koyun'])
  assert.deepEqual(await titles(other), ['Bawer Nakî', 'Serhildan', 'Têla Temburê'])
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM artists WHERE name = 'Ali Baran'").get().n, 2)
})

test('online pages of a split name only show that artist', async (t) => {
  const { call, first, split } = await setup(t)
  const other = await split()
  const all = (o) => [...o.albums, ...o.singles].map((a) => a.title).sort()
  let o = (await call('GET', `/online/artist?artistId=${first}`)).body
  assert.deepEqual(all(o), ['Alaca Koyun', 'Bambaşka', 'Bekleniyorsun'])
  assert.deepEqual(o.topTracks.map((x) => x.title), ['Alaca Koyun', 'Bekleniyorsun'])
  assert.equal(o.artist.library.artistId, first)
  assert.equal(o.artist.fans, null, 'the fans of a shared profile are nobody\'s')
  o = (await call('GET', `/online/artist?artistId=${other}`)).body
  assert.deepEqual(all(o), ['Evina Me', 'Serhildan'])
  assert.equal(o.artist.artworkUrl, null)
  assert.equal(o.artist.note, 'Dersim')
  const tracks = (await call('GET', `/online/artist/tracks?artistId=${other}`)).body.tracks.map((x) => x.title).sort()
  assert.deepEqual(tracks, ['Evina Me', 'Serhildan'])
  assert.equal((await call('GET', `/online/artist-bio?artistId=${other}&name=x`)).body.bio, null, 'no biography of somebody else')
})

test('new releases: only of the followed artist; an unknown label is announced, not downloaded', async (t) => {
  const { call, first, split, deezer, downloads, db } = await setup(t)
  await call('PUT', `/favorites/artist/${first}`)
  await split()
  await call('PUT', '/releases/settings', { autoDownload: true })
  assert.equal((await call('POST', '/releases/check')).body.found, 0, 'first look is silent')
  deezer.albums[500].push(album(21, 'Dediler', 1), album(22, 'Hör mir zu', 1), album(23, 'Sürpriz', 1))
  Object.assign(deezer.labels, { 21: 'Irdas Production', 22: 'Baran Müzik', 23: 'Hiç Görülmemiş Plak' })
  const forget = () => db.prepare("DELETE FROM online_cache WHERE key LIKE 'dz:artist-albums%'").run()
  forget()

  deezer.labelsDown = true
  assert.equal((await call('POST', '/releases/check')).body.found, 0, 'nothing is guessed while labels cannot be read')
  deezer.labelsDown = false
  assert.equal((await call('POST', '/releases/check')).body.found, 2)
  const items = (await call('GET', '/notifications')).body.items
  assert.deepEqual(items.map((n) => n.title).sort(), ['Dediler', 'Sürpriz'])
  assert.ok(items.every((n) => n.data.artistId === first))
  assert.equal(items.find((n) => n.title === 'Sürpriz').data.unsure, true)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const asked = (await call('GET', '/downloads?all=1')).body.items.map((d) => d.title)
  assert.deepEqual(asked, ['Dediler'])
  assert.ok(downloads.every((url) => !url.endsWith('/22') && !url.endsWith('/23')))
})

test('merging back leaves one artist and keeps the followers', async (t) => {
  const { call, first, split, titles, db } = await setup(t)
  const other = await split()
  await call('PUT', `/favorites/artist/${other}`)
  const r = await call('DELETE', `/artists/${other}/namesakes`)
  assert.equal(r.body.artistId, first)
  assert.deepEqual(await titles(first), ['Alaca Koyun', 'Bawer Nakî', 'Serhildan'])
  const page = (await call('GET', `/artists/${first}`)).body
  assert.equal(page.favorite, true)
  assert.ok(!page.note)
  assert.equal((await call('GET', `/artists/${other}`)).status, 404)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artist_rules').get().n, 0)
})

test('invalid splits change nothing; only administrators may split', async (t) => {
  const { call, first, titles } = await setup(t)
  const put = (body) => call('PUT', `/artists/${first}/namesakes`, body)
  assert.equal((await put({ artists: [{ ref: 'a', id: first }] })).status, 400)
  assert.equal((await put({ artists: [{ ref: 'a' }, { ref: 'b' }] })).status, 400, 'the first artist must stay')
  assert.equal((await put({ artists: [{ ref: 'a', id: first }, { ref: 'b' }], labels: { x: 'c' } })).status, 400)
  assert.equal((await call('GET', '/artists/999999/namesakes')).status, 404)
  assert.equal((await titles(first)).length, 3)
  const added = await call('POST', '/admin/users', { username: 'ayse', password: 'supersecret2', role: 'user' })
  assert.ok(added.status < 300, JSON.stringify(added.body))
  const user = (await call('POST', '/auth/login', { username: 'ayse', password: 'supersecret2', client: 'device' })).body.token
  assert.ok(user)
  for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await call(method, `/artists/${first}/namesakes`, method === 'PUT' ? {} : undefined, user)).status, 403, method)
})

test('following another profile of the same name watches that profile', async (t) => {
  const { call, db } = await setup(t)
  db.prepare("DELETE FROM online_cache").run()
  const a = (await call('PUT', '/follows/artists', { name: 'Yeni Biri', deezerId: '700' })).body
  const state = (id) => db.prepare('SELECT id, deezer_id FROM artists WHERE name = ? ORDER BY id').all(id)
  assert.equal(state('Yeni Biri')[0].deezer_id, '700')
  await call('PUT', '/follows/artists', { name: 'Yeni Biri', deezerId: '800' })
  assert.deepEqual(state('Yeni Biri').map((r) => r.deezer_id), ['700', '800'], 'two artists, one name')
  await call('DELETE', '/follows/artists?name=Yeni%20Biri&deezerId=800')
  assert.deepEqual(state('Yeni Biri').map((r) => r.deezer_id), ['700'])
  assert.ok(a)
})

test('a database of an earlier version gets the new tables, also at version 21', async (t) => {
  const { openPlayerDatabase } = await import('../modules/player/db.js')
  const dir = tmpDir('namesakes-db')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const open = () => openPlayerDatabase(dir)
  let db = await open()
  db.close()
  const raw = new DatabaseSync(path.join(dir, 'player.db'))
  raw.exec('DROP TABLE artist_rules; DROP TABLE artist_releases; ALTER TABLE artists DROP COLUMN note; ALTER TABLE artists DROP COLUMN deezer_id; ALTER TABLE artists DROP COLUMN no_photo; DROP INDEX IF EXISTS idx_tracks_label; ALTER TABLE tracks DROP COLUMN label; ALTER TABLE tracks DROP COLUMN artist_profile; ALTER TABLE playlists DROP COLUMN rules; PRAGMA user_version = 21')
  raw.close()
  db = await open()
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 26)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artist_rules').get().n, 0)
  db.close()
})

test('an online song or album of a shared store profile names its own artist', async (t) => {
  const { call, first, split } = await setup(t)
  const before = (await call('GET', '/online/album?provider=deezer&id=2')).body
  assert.equal(before.album.namesakeId, undefined)
  const second = await split()
  const theirs = (await call('GET', '/online/album?provider=deezer&id=2')).body
  assert.equal(theirs.album.namesakeId, second)
  assert.equal(theirs.tracks[0].namesakeId, second)
  assert.equal((await call('GET', '/online/album?provider=deezer&id=1')).body.album.namesakeId, first)
})

test('the online songs of an artist with a long discography are complete', async (t) => {
  const { call, deezer, first } = await setup(t)
  deezer.albums[500] = Array.from({ length: 150 }, (_, i) => album(1000 + i, `Eser ${i}`, i + 1))
  const r = (await call('GET', `/online/artist/tracks?artistId=${first}`)).body
  assert.equal(r.pending, 0)
  assert.equal(r.tracks.filter((x) => x.title.startsWith('Eser ')).length, 150)
})

test('automatic division: by songs, language and people; unclear ones are marked', () => {
  const tr = ['Yağmurun Altında', 'Gözlerin Karanlık', 'Sevdanın Yükü', 'Dağların Başında', 'Ağlıyorum Yalnız']
  const ku = ['Bawer Nakî', 'Evîna Me', 'Xewna Şevê', 'Dilê Min Dişewitî', 'Ez Çûm Welatê']
  const release = (title, songs, people = []) => ({ title, songs, people })
  const units = [
    { key: 'a', label: 'a', releases: tr.map((x) => release(x, [x], ['Yusuf'])) },
    { key: 'b', label: 'b', releases: ku.map((x) => release(x, [x], ['Şêrko'])) },
    { key: 'c', label: 'c', releases: [release('Seçmeler', [tr[0], tr[2]])] },
    { key: 'd', label: 'd', releases: [release('Berhem', [ku[1], ku[3]])] },
    { key: 'e', label: 'e', releases: [release('Solo', ['Solo'])] }
  ]
  const { groups, clear } = guessNamesakes(units, { self: 'ali baran' })
  assert.notEqual(groups.get('a'), groups.get('b'))
  assert.equal(groups.get('c'), groups.get('a'))
  assert.equal(groups.get('d'), groups.get('b'))
  assert.deepEqual(['a', 'b', 'c', 'd', 'e'].filter((k) => !clear.has(k)), ['e'])
  assert.equal(guessNamesakes(units.slice(0, 1)), null)

  const artists = [{ id: 1, releases: units[0].releases }, { id: 2, releases: units[1].releases }]
  assert.equal(placeNamesake(artists, release('Xewna Şevê', ['Xewna Şevê'], ['Şêrko'])), 2)
  assert.equal(placeNamesake(artists, release('Solo', ['Solo'])), null)
})

test('the dialog gets an automatic division and it can be saved as it is', async (t) => {
  const { call, first } = await setup(t)
  const r = (await call('GET', `/artists/${first}/namesakes`)).body
  assert.ok(r.suggestion)
  const keys = r.groups.flatMap((g) => g.releases.map((x) => x.key)).sort()
  assert.deepEqual(Object.keys(r.suggestion.releases).sort(), keys)
  assert.ok(r.suggestion.check.every((k) => keys.includes(k)))
})
