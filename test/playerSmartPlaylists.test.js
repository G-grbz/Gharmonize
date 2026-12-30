import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { writeTrack, age, tmpDir, silentLogger } from './fixtures/playerAudio.mjs'
import { startPlayerService } from '../modules/player/service.js'
import { createCatalog } from '../modules/player/catalog.js'
import { normalizeRules } from '../modules/player/smartPlaylists.js'

const DAY = 24 * 60 * 60 * 1000

async function start(t) {
  const root = tmpDir('ghp-smart-')
  const library = path.join(root, 'outputs')
  const add = async (artist, title, extra = {}) => {
    const file = path.join(library, artist, `${title}.mp3`)
    await writeTrack(file, { title, artist, album: `${artist} Albümü`, ...extra })
    age(file)
  }
  await add('Barış Manço', 'Dağlar Dağlar', { genre: ['Anadolu Rock'], year: 1970, trackNumber: '1' })
  await add('Barış Manço', 'Gülpembe', { genre: ['Anadolu Rock'], year: 1981, trackNumber: '2' })
  await add('Sezen Aksu', 'Gülümse', { genre: ['Pop'], year: 1991 })
  await add('Miles Davis', 'So What', { genre: ['Jazz'], year: 1959 })
  await add('Yeni', 'Şarkı', { genre: ['K-Pop'], year: 2024 })
  const service = await startPlayerService({
    env: {}, logger: silentLogger, dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache'), defaultLibraryDir: library,
    initialScanDelayMs: -1, backupDelayMs: -1, appUpdateOptions: { enabled: false }, tailscaleProbe: { get: async () => ({}) }
  })
  t.after(async () => { await service.stop(); fs.rmSync(root, { recursive: true, force: true }) })
  await service.context.scanner.requestScan('all')
  const { db, auth } = service.context
  const user = auth.createUser({ username: 'ali', password: 'supersecret', libraryAccess: 'all' })
  const friend = auth.createUser({ username: 'veli', password: 'supersecret', libraryAccess: 'all' })
  const clock = { now: Date.now() }
  const catalog = createCatalog(db, { now: () => clock.now })
  const id = (title) => db.prepare('SELECT id FROM tracks WHERE title = ?').get(title).id
  const titles = (rules, extra = {}) => {
    const pl = catalog.createPlaylist(user.id, { name: 'x', rules: { sort: 'artist', ...extra, rules } })
    catalog.deletePlaylist(pl.id, user.id)
    return pl.tracks.map((x) => x.title)
  }
  return { service, catalog, user, friend, clock, id, titles, db }
}

test('rules on text, year, likes and listening pick the right songs', async (t) => {
  const { catalog, user, clock, id, titles } = await start(t)
  const all = ['Dağlar Dağlar', 'Gülpembe', 'So What', 'Gülümse', 'Şarkı']
  assert.deepEqual(titles([]), all)
  assert.deepEqual(titles([{ field: 'artist', op: 'contains', value: 'BARIS' }]), ['Dağlar Dağlar', 'Gülpembe'], 'folded like the search')
  assert.deepEqual(titles([{ field: 'title', op: 'contains', value: 'gul' }]), ['Gülpembe', 'Gülümse'])
  assert.deepEqual(titles([{ field: 'title', op: 'contains', value: '%' }]), [], 'wildcards are plain characters')
  assert.deepEqual(titles([{ field: 'genre', op: 'notContains', value: 'pop' }]), ['Dağlar Dağlar', 'Gülpembe', 'So What'])
  assert.deepEqual(titles([{ field: 'year', op: 'atLeast', value: 1980 }, { field: 'year', op: 'atMost', value: 1999 }]), ['Gülpembe', 'Gülümse'])
  assert.deepEqual(titles([{ field: 'genre', op: 'contains', value: 'jazz' }, { field: 'year', op: 'atLeast', value: 2000 }], { match: 'any' }), ['So What', 'Şarkı'])

  catalog.setFavorite(user.id, 'track', id('Gülpembe'), true)
  catalog.setFavorite(user.id, 'track', id('So What'), true)
  clock.now += 100 * DAY
  catalog.recordPlay(user.id, { trackId: id('So What'), playedMs: 40_000 })
  catalog.recordPlay(user.id, { trackId: id('Gülpembe'), playedMs: 100 })
  const unheard = [{ field: 'liked', op: 'is' }, { field: 'played', op: 'notWithin', value: 90 }]
  assert.deepEqual(titles(unheard), ['Gülpembe'], 'skipping a song is not hearing it')
  clock.now += 91 * DAY
  assert.deepEqual(titles(unheard), ['Gülpembe', 'So What'])
  assert.deepEqual(titles([{ field: 'plays', op: 'atMost', value: 0 }, { field: 'liked', op: 'isNot' }]), ['Dağlar Dağlar', 'Gülümse', 'Şarkı'])
  assert.deepEqual(titles([{ field: 'added', op: 'within', value: 30 }]), [])
  assert.deepEqual(titles([], { sort: 'mostPlayed', limit: 1 }), ['So What'])
})

test('a smart playlist updates itself, is read-only and can become a normal one', async (t) => {
  const { catalog, user, friend, id } = await start(t)
  const rules = { rules: [{ field: 'liked', op: 'is' }], sort: 'recent', limit: 50 }
  const pl = catalog.createPlaylist(user.id, { name: 'Beğendiklerim', isPublic: true, trackIds: [id('Şarkı')], rules })
  assert.deepEqual([pl.smart, pl.owned, pl.editable, pl.trackCount], [true, true, false, 0])
  catalog.setFavorite(user.id, 'track', id('Gülümse'), true)
  const now = catalog.getPlaylist(pl.id, user.id)
  assert.deepEqual(now.tracks.map((x) => x.title), ['Gülümse'])
  assert.equal(now.trackCount, 1)
  assert.deepEqual(now.rules.rules, rules.rules)

  const shared = catalog.getPlaylist(pl.id, friend.id)
  assert.deepEqual(shared.tracks.map((x) => x.title), ['Gülümse'], 'follows the likes of its owner')
  assert.equal(shared.rules, undefined, 'the rules stay with the owner')
  assert.equal(shared.owned, false)

  for (const change of [
    () => catalog.addPlaylistTracks(pl.id, user.id, [id('Şarkı')]),
    () => catalog.removePlaylistEntry(pl.id, user.id, now.tracks[0].entryId),
    () => catalog.movePlaylistEntry(pl.id, user.id, now.tracks[0].entryId, 0)
  ]) assert.throws(change, { code: 'SMART_PLAYLIST' })
  assert.throws(() => catalog.updatePlaylist(pl.id, friend.id, { rules }), { code: 'FORBIDDEN' })

  const changed = catalog.updatePlaylist(pl.id, user.id, { rules: { rules: [{ field: 'artist', op: 'contains', value: 'miles' }] } })
  assert.deepEqual(changed.tracks.map((x) => x.title), ['So What'])
  const renamed = catalog.updatePlaylist(pl.id, user.id, { name: 'Caz' })
  assert.equal(renamed.smart, true)
  const plain = catalog.updatePlaylist(pl.id, user.id, { rules: null })
  assert.deepEqual([plain.smart, plain.editable, plain.tracks.length], [undefined, true, 1])
  assert.equal(catalog.addPlaylistTracks(pl.id, user.id, [id('Şarkı')]).tracks.length, 2)
  assert.throws(() => catalog.updatePlaylist(pl.id, user.id, { rules }), { code: 'NOT_SMART_PLAYLIST' })
  assert.equal(catalog.previewSmart(user.id, { rules: [], limit: 3 }).count, 3)
})

test('random order holds for a day and wrong rules are refused', async (t) => {
  const { catalog, user, clock } = await start(t)
  const pl = catalog.createPlaylist(user.id, { name: 'r', rules: { rules: [], sort: 'random' } })
  const order = () => catalog.getPlaylist(pl.id, user.id).tracks.map((x) => x.id).join()
  clock.now = Math.ceil(clock.now / DAY) * DAY
  const first = order()
  clock.now += DAY / 2
  assert.equal(order(), first)
  // Real other orders, whatever the date: not the same one started elsewhere.
  const turned = (list) => { const ids = list.split(','); const at = ids.indexOf(String(Math.min(...ids))); return [...ids.slice(at), ...ids.slice(0, at)].join() }
  const days = new Set()
  for (let i = 0; i < 60; i += 1) { clock.now += DAY; days.add(turned(order())) }
  assert.ok(days.size > 3, `${days.size} orders`)

  for (const rules of [
    'x', [], { rules: 'x' }, { rules: [{ field: 'constructor', op: 'is' }] }, { rules: [{ field: 'title', op: 'contains', value: '  ' }] },
    { rules: [{ field: 'year', op: 'atLeast', value: '1; DROP TABLE users' }] }, { rules: [{ field: 'plays', op: 'atLeast', value: -1 }] },
    { rules: [{ field: 'liked', op: 'contains' }] }, { rules: Array.from({ length: 21 }, () => ({ field: 'liked', op: 'is' })) }
  ]) assert.throws(() => catalog.createPlaylist(user.id, { name: 'bad', rules }), { code: 'SMART_RULES_INVALID' })
  assert.deepEqual(normalizeRules({ rules: [], sort: 'toString', limit: 99999, match: 'nope' }), { match: 'all', rules: [], sort: 'random', limit: 1000 })
})
