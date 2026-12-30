import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { tmpDir, silentLogger, writeTrack, waitFor } from './fixtures/playerAudio.mjs'
import { startPlayerService } from '../modules/player/service.js'
import { createPlayerApp } from '../modules/player/listener.js'
import { toXml } from '../modules/player/subsonic.js'

const md5 = (v) => crypto.createHash('md5').update(v).digest('hex')

async function setup(t) {
  const root = tmpDir('ghp-subsonic-')
  const library = path.join(root, 'outputs')
  const song = (name, tags, options) => writeTrack(path.join(library, name), tags, options)
  fs.mkdirSync(library, { recursive: true })
  await song('a1.mp3', { title: 'Gülpembe', artist: 'Barış Manço', album: 'Yeni Bir Gün', trackNumber: 1, year: 1979, genre: 'Rock' }, { cover: true })
  await song('a2.mp3', { title: 'Sarı Çizmeli & "Mehmet"', artist: 'Barış Manço', album: 'Yeni Bir Gün', trackNumber: 2, year: 1979, genre: 'Rock' })
  await song('b1.mp3', { title: 'Gülümse', artist: 'Sezen Aksu', album: 'Gülümse', trackNumber: 1, year: 1991, genre: 'Pop' })
  await song('c1.mp3', { title: 'Albümsüz', artist: 'Sezen Aksu', genre: 'Pop' })
  const service = await startPlayerService({
    env: {}, logger: silentLogger, dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache'), defaultLibraryDir: library,
    initialScanDelayMs: -1, backupDelayMs: -1, appUpdateOptions: { enabled: false }, tailscaleProbe: { get: async () => ({}) }
  })
  const server = await new Promise((resolve) => { const s = http.createServer(createPlayerApp({ handle: service.router, rest: service.rest })).listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(async () => { await new Promise((r) => { server.close(r); server.closeAllConnections() }); await service.stop(); fs.rmSync(root, { recursive: true, force: true }) })
  const { auth, scanner, updateConfig } = service.context
  auth.createUser({ username: 'admin', password: 'supersecret', role: 'admin' })
  const ali = auth.createUser({ username: 'ali', password: 'supersecret', libraryAccess: 'all' })
  await scanner.requestScan('all')
  const base = `http://127.0.0.1:${server.address().port}`
  const account = async (method, username = 'ali') => {
    const login = await fetch(`${base}/api/player/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'supersecret', client: 'device' }) })
    const r = await fetch(`${base}/api/player/subsonic`, { method, headers: { authorization: `Bearer ${(await login.json()).token}` } })
    return { status: r.status, body: await r.json() }
  }
  const raw = (method, params = {}, options) => fetch(`${base}/rest/${method}?${new URLSearchParams(Object.entries(params).flatMap(([k, v]) => [].concat(v).map((x) => [k, x])))}`, options)
  return { service, ali, base, account, raw, updateConfig, db: service.context.db }
}

test('off by default; the player password never works, the generated one does', async (t) => {
  const { service, ali, account, raw, updateConfig, base } = await setup(t)
  assert.equal((await raw('ping')).status, 404)
  assert.deepEqual((await account('GET')).body, { enabled: false })
  assert.equal((await account('POST')).status, 409)
  updateConfig({ subsonicEnabled: true })

  const call = async (params) => (await (await raw('ping.view', { v: '1.16.1', c: 'Test', f: 'json', ...params })).json())['subsonic-response']
  assert.equal((await call({})).error.code, 10)
  // Without a generated password nothing matches, an empty one least of all.
  assert.equal((await call({ u: 'ali', p: 'supersecret' })).error.code, 40)
  assert.equal((await call({ u: 'ali', t: md5('salt'), s: 'salt' })).error.code, 40)

  const { password, username, active } = (await account('POST')).body
  assert.deepEqual([username, active], ['ali', true])
  assert.match(password, /^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/)
  const signedIn = [{ u: 'ali', p: password }, { u: 'Ali', p: `enc:${Buffer.from(password).toString('hex')}` }, { u: 'ali', t: md5(`${password}abc`), s: 'abc' }, { apiKey: password }]
  for (const params of signedIn) assert.equal((await call(params)).status, 'ok', JSON.stringify(Object.keys(params)))
  assert.equal((await call({ u: 'ali', p: 'supersecret' })).error.code, 40)
  assert.equal((await call({ u: 'admin', p: password })).error.code, 40)
  assert.equal((await call({ u: 'ali', apiKey: password })).error.code, 43)
  assert.equal((await call({ apiKey: 'x' })).error.code, 44)

  const seen = (await account('GET')).body
  assert.equal(seen.client, 'Test')
  assert.ok(seen.lastUsedAt)
  assert.equal(JSON.stringify(seen).includes(password), false, 'shown only once')
  // Sent as a form, also from a web app of another address.
  const form = await fetch(`${base}/rest/ping`, { method: 'POST', headers: { origin: 'https://app.example' }, body: new URLSearchParams({ u: 'ali', p: password, f: 'json' }) })
  assert.equal((await form.json())['subsonic-response'].status, 'ok')
  assert.equal(form.headers.get('access-control-allow-origin'), '*')
  // It is no key to the player itself.
  assert.equal((await fetch(`${base}/api/player/me`, { headers: { authorization: `Bearer ${password}` } })).status, 401)

  const next = (await account('POST')).body.password
  assert.equal((await call({ u: 'ali', p: password })).error.code, 40)
  service.context.auth.updateUser(ali.id, { disabled: true })
  assert.equal((await call({ u: 'ali', p: next })).error.code, 40)
  service.context.auth.updateUser(ali.id, { disabled: false })
  assert.equal((await account('DELETE')).body.active, false)
  assert.equal((await call({ u: 'ali', p: next })).error.code, 40)
})

test('answers in XML and JSON', async (t) => {
  assert.equal(toXml('a', { x: 1, y: true, z: undefined, value: 'k<l', b: [{ q: '"&\u0001' }, {}], versions: [1] }), '<a x="1" y="true">k&lt;l<b q="&quot;&amp;"/><b/><versions>1</versions></a>')
  const { service, ali, raw, updateConfig } = await setup(t)
  updateConfig({ subsonicEnabled: true })
  const apiKey = service.context.subsonic.create(ali.id).password
  const open = await (await raw('getOpenSubsonicExtensions', { f: 'json' })).json()
  assert.ok(open['subsonic-response'].openSubsonicExtensions.some((e) => e.name === 'formPost'))
  const found = await raw('search3', { apiKey, query: 'mehmet' })
  assert.match(found.headers.get('content-type'), /application\/xml/)
  const xml = await found.text()
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<subsonic-response xmlns="http:\/\/subsonic.org\/restapi" status="ok" version="1.16.1"/)
  assert.match(xml, /title="Sarı Çizmeli &amp; &quot;Mehmet&quot;"/)
  assert.match(await (await raw('getSong', { apiKey, id: 'tr-999' })).text(), /status="failed"[^>]*><error code="70"/)
  assert.match(await (await raw('constructor', { apiKey })).text(), /<error code="0"/)
})

test('browsing, playing and changing things as an app does', async (t) => {
  const { service, ali, raw, updateConfig, db } = await setup(t)
  updateConfig({ subsonicEnabled: true })
  const apiKey = service.context.subsonic.create(ali.id).password
  const api = async (method, params) => {
    const r = (await (await raw(method, { apiKey, f: 'json', c: 'Test', ...params })).json())['subsonic-response']
    if (r.status !== 'ok') throw Object.assign(new Error(r.error.message), r.error)
    return r
  }
  const names = (items) => items.map((x) => x.title || x.name)

  const { index } = (await api('getArtists')).artists
  assert.deepEqual(index.map((i) => [i.name, names(i.artist)]), [['B', ['Barış Manço']], ['S', ['Sezen Aksu']]])
  const manco = (await api('getArtist', { id: index[0].artist[0].id })).artist
  assert.deepEqual([names(manco.album), manco.album[0].songCount, manco.album[0].year], [['Yeni Bir Gün'], 2, 1979])
  const album = (await api('getAlbum', { id: manco.album[0].id })).album
  const [gulpembe, sari] = album.song
  assert.deepEqual([gulpembe.title, gulpembe.track, gulpembe.suffix, gulpembe.contentType, gulpembe.artistId, gulpembe.albumId], ['Gülpembe', 1, 'mp3', 'audio/mpeg', manco.id, album.id])

  // A song without an album can be reached through its artist.
  const sezen = (await api('getArtist', { id: index[1].artist[0].id })).artist
  assert.deepEqual(names(sezen.album), ['Gülümse', 'Singles'])
  const single = (await api('getAlbum', { id: sezen.album[1].id })).album.song[0]
  assert.deepEqual([single.title, single.albumId], ['Albümsüz', sezen.album[1].id])
  assert.deepEqual(names((await api('getMusicDirectory', { id: sezen.id })).directory.child), ['Gülümse', 'Singles'])

  const all = (await api('search3', { query: '""', songCount: 3, albumCount: 0, artistCount: 500 })).searchResult3
  const rest = (await api('search3', { query: '""', songCount: 3, songOffset: 3 })).searchResult3
  assert.deepEqual([all.song.length, all.album.length, all.artist.length, rest.song.length], [3, 0, 2, 1])
  assert.equal(new Set([...all.song, ...rest.song].map((s) => s.id)).size, 4)
  assert.deepEqual(names((await api('getAlbumList2', { type: 'byYear', fromYear: 1995, toYear: 1970 })).albumList2.album), ['Gülümse', 'Yeni Bir Gün'])
  assert.deepEqual(names((await api('getAlbumList2', { type: 'byYear', fromYear: 1970, toYear: 1980 })).albumList2.album), ['Yeni Bir Gün'])
  assert.deepEqual((await api('getAlbumList2', { type: 'recent' })).albumList2.album, [])
  assert.equal((await api('getSongsByGenre', { genre: 'Pop' })).songsByGenre.song.length, 2)
  assert.equal((await api('getRandomSongs', { size: 10, genre: 'Rock' })).randomSongs.song.length, 2)
  assert.deepEqual((await api('getGenres')).genres.genre.map((g) => [g.value, g.songCount]).sort(), [['Pop', 2], ['Rock', 2]])

  await api('star', { id: gulpembe.id, albumId: album.id })
  const stars = (await api('getStarred2')).starred2
  assert.deepEqual([names(stars.song), names(stars.album), stars.artist], [['Gülpembe'], ['Yeni Bir Gün'], []])
  assert.ok(Date.parse(stars.song[0].starred) > 1e12)
  await api('unstar', { id: gulpembe.id })
  assert.deepEqual((await api('getStarred2')).starred2.song, [])

  // Playlists: made, changed by place in the list, written anew.
  const list = (await api('createPlaylist', { name: 'Yol', songId: [gulpembe.id, sari.id, gulpembe.id] })).playlist
  assert.deepEqual([names(list.entry), list.owner, list.readonly], [['Gülpembe', sari.title, 'Gülpembe'], 'ali', false])
  await api('updatePlaylist', { playlistId: list.id, songIndexToRemove: 0, songIdToAdd: single.id, name: 'Yolculuk' })
  let now = (await api('getPlaylist', { id: list.id })).playlist
  assert.deepEqual([now.name, names(now.entry)], ['Yolculuk', [sari.title, 'Gülpembe', 'Albümsüz']])
  now = (await api('createPlaylist', { playlistId: list.id, songId: [single.id] })).playlist
  assert.deepEqual(names(now.entry), ['Albümsüz'])
  const smart = service.context.catalog.createPlaylist(ali.id, { name: 'Akıllı', rules: { match: 'all', rules: [{ field: 'genre', op: 'contains', value: 'Rock' }] } })
  const shown = (await api('getPlaylists')).playlists.playlist.find((p) => p.id === `pl-${smart.id}`)
  assert.deepEqual([shown.readonly, shown.songCount], [true, 2])
  await assert.rejects(api('updatePlaylist', { playlistId: shown.id, songIdToAdd: single.id }))
  await api('deletePlaylist', { id: list.id })
  await assert.rejects(api('getPlaylist', { id: list.id }), { code: 70 })

  // A listen that was kept on the phone counts at its own time.
  const heard = Date.now() - 3 * 86_400_000
  await api('scrobble', { id: gulpembe.id, submission: false })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM play_history').get().n, 0)
  await api('scrobble', { id: gulpembe.id, time: heard, submission: 'True' })
  const play = db.prepare('SELECT * FROM play_history').get()
  assert.ok(play.played_at >= heard && play.played_at < heard + 10_000)
  assert.deepEqual(names((await api('getAlbumList2', { type: 'frequent' })).albumList2.album), ['Yeni Bir Gün'])

  await api('savePlayQueue', { id: [gulpembe.id, sari.id], current: sari.id, position: 1234 })
  const queue = (await api('getPlayQueue')).playQueue
  assert.deepEqual([names(queue.entry), queue.current, queue.position, queue.changedBy], [['Gülpembe', sari.title], sari.id, 1234, 'Test'])

  const media = (method, params, headers) => raw(method, { apiKey, ...params }, { headers })
  const part = await media('stream', { id: gulpembe.id }, { range: 'bytes=0-99' })
  assert.deepEqual([part.status, part.headers.get('content-type'), (await part.arrayBuffer()).byteLength], [206, 'audio/mpeg', 100])
  assert.match((await media('download', { id: gulpembe.id })).headers.get('content-disposition'), /a1\.mp3/)
  const cover = await media('getCoverArt', { id: gulpembe.coverArt, size: 100 })
  assert.deepEqual([cover.status, cover.headers.get('content-type').startsWith('image/')], [200, true])
  assert.match(await (await media('getCoverArt', { id: 'pl-999' })).text(), /code="70"/)
  await waitFor(() => !service.context.scanner.isRunning())
  await assert.rejects(api('startScan'), { code: 50 })
  assert.deepEqual((await api('getScanStatus')).scanStatus, { scanning: false, count: 4 })
})

test('only libraries the user may see', async (t) => {
  const { service, raw, updateConfig } = await setup(t)
  updateConfig({ subsonicEnabled: true })
  const eve = service.context.auth.createUser({ username: 'eve', password: 'supersecret', libraryAccess: [] })
  const apiKey = service.context.subsonic.create(eve.id).password
  const id = service.context.db.prepare('SELECT id FROM tracks LIMIT 1').get().id
  for (const [method, params] of [['getSong', { id: `tr-${id}` }], ['stream', { id: `tr-${id}` }], ['download', { id: `tr-${id}` }], ['getCoverArt', { id: `tr-${id}` }], ['getAlbum', { id: 'al-1' }], ['getArtist', { id: 'ar-1' }]]) {
    assert.match(await (await raw(method, { apiKey, ...params })).text(), /code="70"/, method)
  }
  assert.match(await (await raw('search3', { apiKey, query: '' })).text(), /<searchResult3\/>/)
})
