// Subsonic / OpenSubsonic API for other music apps (Symfonium, DSub, Feishin…).
//
// Off by default. It answers under /rest, where such apps expect it. Their
// sign-in needs a readable password on the server (md5 of password + salt), so
// it never uses the player password: each user gets a generated one that only
// works here and can be replaced or removed at any time.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import { rateLimit } from '../rateLimit.js'
import { networkGate } from './network.js'
import { getRemoteAccessMode } from './gate.js'
import { CatalogError } from './catalog.js'
import { contentTypeForFile } from './stream.js'

export const SUBSONIC_VERSION = '1.16.1'
const EXTENSIONS = { apiKeyAuthentication: [1], formPost: [1], songLyrics: [1] }
const KINDS = { tr: 'track', al: 'album', ar: 'artist', pl: 'playlist' }
const PAGE = 500
const MAX_ITEMS = 10_000
const TOUCH_MS = 5 * 60_000
// Songs without an album are shown under this name for each artist.
const SINGLES = 'Singles'
const PASSWORD_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'

export class SubsonicError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

/** An error of the API itself; the numbers are part of its definition. */
class ApiError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
const notFound = () => new ApiError(70, 'Not found.')

function newPassword() {
  const chars = Array.from({ length: 16 }, () => PASSWORD_CHARS[crypto.randomInt(PASSWORD_CHARS.length)]).join('')
  return chars.match(/.{4}/g).join('-')
}

const same = (a, b) => {
  const [x, y] = [a, b].map((v) => crypto.createHash('sha256').update(String(v)).digest())
  return crypto.timingSafeEqual(x, y)
}

export function createSubsonicAccounts({ db, getConfig, now = () => Date.now() }) {
  const q = (sql) => db.prepare(sql)
  const enabled = () => Boolean(getConfig().subsonicEnabled)
  const ACCOUNT = 'SELECT s.*, u.username, u.disabled FROM subsonic_accounts s JOIN users u ON u.id = s.user_id'

  function status(userId) {
    if (!enabled()) return { enabled: false }
    const row = q(`${ACCOUNT} WHERE s.user_id = ?`).get(Number(userId))
    return {
      enabled: true,
      username: q('SELECT username FROM users WHERE id = ?').get(Number(userId))?.username || '',
      active: Boolean(row),
      createdAt: row?.created_at ?? null,
      lastUsedAt: row?.last_used_at ?? null,
      client: row?.client || ''
    }
  }

  /** A new password; the earlier one stops working. It is shown only now. */
  function create(userId) {
    if (!enabled()) throw new SubsonicError('SUBSONIC_OFF', 'Access for Subsonic apps is switched off.', 409)
    const password = newPassword()
    q(`INSERT INTO subsonic_accounts (user_id, password, created_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET password = excluded.password, created_at = excluded.created_at, last_used_at = NULL, client = ''`)
      .run(Number(userId), password, now())
    return { ...status(userId), password }
  }

  function remove(userId) {
    q('DELETE FROM subsonic_accounts WHERE user_id = ?').run(Number(userId))
    return status(userId)
  }

  /** The account behind a request, or an ApiError. */
  function signIn({ u, p, t, s, apiKey, c } = {}) {
    let row
    if (apiKey) {
      if (u) throw new ApiError(43, 'Send either an API key or a username.')
      row = q(`${ACCOUNT} WHERE s.password = ?`).get(String(apiKey))
      if (!row || row.disabled) throw new ApiError(44, 'Invalid API key.')
    } else {
      if (!u || !(p || (t && s))) throw new ApiError(10, 'Required parameter is missing: u and p, or u, t and s.')
      row = q(`${ACCOUNT} WHERE u.username = ? COLLATE NOCASE`).get(String(u))
      const given = String(p || '')
      const plain = given.startsWith('enc:') ? Buffer.from(given.slice(4), 'hex').toString('utf8') : given
      const password = row?.password || ''
      const ok = t && s
        ? same(String(t).toLowerCase(), crypto.createHash('md5').update(password + s).digest('hex'))
        : same(plain, password)
      if (!row || !ok || row.disabled) throw new ApiError(40, 'Wrong username or password. Use the app password from the player account page.')
    }
    if (now() - (row.last_used_at || 0) > TOUCH_MS) {
      q('UPDATE subsonic_accounts SET last_used_at = ?, client = ? WHERE user_id = ?').run(now(), String(c || '').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 60), row.user_id)
    }
    return row
  }

  function saveQueue(userId, queue) {
    q('UPDATE subsonic_accounts SET queue = ? WHERE user_id = ?').run(queue ? JSON.stringify(queue) : '', Number(userId))
  }

  function loadQueue(row) {
    try { return JSON.parse(row.queue) } catch { return null }
  }

  return { enabled, status, create, remove, signIn, saveQueue, loadQueue }
}

// ---- answers ---------------------------------------------------------------

const escapeXml = (value) => String(value)
  // Characters that XML 1.0 does not allow at all.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replace(/[&<>"\n\r\t]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] || `&#${c.charCodeAt(0)};`))

// Values become attributes, objects and lists become elements, "value" is the text.
export function toXml(name, node) {
  if (typeof node !== 'object') return `<${name}>${escapeXml(node)}</${name}>`
  let attributes = ''
  let children = ''
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) children += value.map((item) => toXml(key, item)).join('')
    else if (typeof value === 'object') children += toXml(key, value)
    else if (key === 'value') children += escapeXml(value)
    else attributes += ` ${key}="${escapeXml(value)}"`
  }
  return children ? `<${name}${attributes}>${children}</${name}>` : `<${name}${attributes}/>`
}

export function createSubsonicRouter(ctx, { getMode = () => getRemoteAccessMode(), version = '' } = {}) {
  const { db, subsonic, auth, catalog, artwork, stream, lyrics, libraries, scanner, recordPlay, getConfig } = ctx
  const q = (sql) => db.prepare(sql)
  const router = express.Router()

  function send(req, res, body, status = 'ok') {
    const answer = { status, version: SUBSONIC_VERSION, type: 'gharmonize', serverVersion: version, openSubsonic: true, ...body }
    res.set('Cache-Control', 'no-store')
    if (String(req.args?.f || '').startsWith('json')) return res.json({ 'subsonic-response': answer })
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n${toXml('subsonic-response', { xmlns: 'http://subsonic.org/restapi', ...answer })}`)
  }

  // ---- ids and lists -------------------------------------------------------

  // "al-5" → { kind: 'album', id: 5 }; covers carry their version: "al-5_x7f".
  function parseId(value, kinds = null) {
    const m = /^(tr|al|ar|as|pl)-(\d{1,15})(?:_[\w-]*)?$/.exec(String(value ?? ''))
    if (value === undefined || value === '') throw new ApiError(10, 'Required parameter is missing: id.')
    const found = m && { kind: m[1] === 'as' ? 'singles' : KINDS[m[1]], id: Number(m[2]) }
    if (!found || (kinds && !kinds.includes(found.kind))) throw notFound()
    return found
  }
  const trackId = (value) => parseId(value, ['track']).id
  const list = (value) => (value === undefined ? [] : [].concat(value))
  const count = (value, fallback, max = MAX_ITEMS) => {
    const n = Math.floor(Number(value ?? fallback))
    return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : fallback
  }
  const flag = (value) => ['true', '1'].includes(String(value).toLowerCase())

  // The catalog gives at most 500 at once; apps may ask for more.
  function pages(read, wanted = Infinity, offset = 0) {
    const items = []
    while (items.length < wanted) {
      const limit = Math.min(PAGE, wanted - items.length)
      const next = read({ limit, offset: offset + items.length })
      items.push(...next)
      if (next.length < limit) break
    }
    return items
  }

  const iso = (ms) => (ms ? new Date(ms).toISOString() : undefined)
  const starredAt = (uid, type, items) => {
    if (!items.some((item) => item.favorite)) return () => undefined
    const dates = new Map(q('SELECT item_id, created_at FROM favorites WHERE user_id = ? AND item_type = ?').all(uid, type).map((r) => [r.item_id, r.created_at]))
    return (item) => (item.favorite ? iso(dates.get(item.id) || 1) : undefined)
  }
  const cover = (uid, kind, id) => {
    const ver = artwork.versionFor?.(KINDS[kind], id, uid)
    return `${kind}-${id}${ver ? `_${ver}` : ''}`
  }
  const people = (item) => (item.artists || (item.artistId ? [{ id: item.artistId, name: item.artist }] : [])).map((a) => ({ id: `ar-${a.id}`, name: a.name }))

  // ---- shapes --------------------------------------------------------------

  function songs(uid, tracks) {
    const starred = starredAt(uid, 'track', tracks)
    const files = new Map(q('SELECT id, rel_path FROM tracks WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(tracks.map((t) => t.id))).map((r) => [r.id, r.rel_path]))
    return tracks.map((t) => {
      const file = String(files.get(t.id) || '')
      const albumId = t.albumId ? `al-${t.albumId}` : t.artistId ? `as-${t.artistId}` : undefined
      return {
        id: `tr-${t.id}`, parent: albumId, isDir: false, title: t.title, album: t.album || SINGLES, artist: t.artist || '',
        track: t.trackNo ?? undefined, discNumber: t.discNo ?? undefined, year: t.year ?? undefined, genre: t.genre || undefined,
        coverArt: cover(uid, 'tr', t.id), size: t.size, contentType: contentTypeForFile(file), suffix: path.extname(file).slice(1).toLowerCase() || undefined,
        duration: Math.round(t.duration || 0), bitRate: t.bitrate ? Math.round(t.bitrate / 1000) : undefined, bitDepth: t.bitDepth ?? undefined,
        samplingRate: t.sampleRate ?? undefined, channelCount: t.channels ?? undefined, path: file, created: iso(t.addedAt), starred: starred(t),
        albumId, artistId: t.artistId ? `ar-${t.artistId}` : undefined, type: 'music', mediaType: 'song', isVideo: false,
        displayArtist: t.artist || '', displayAlbumArtist: t.albumArtist || undefined, artists: people(t),
        genres: t.genre ? [{ name: t.genre }] : [], replayGain: { trackGain: t.replayGain?.track ?? undefined, albumGain: t.replayGain?.album ?? undefined }
      }
    })
  }

  function albums(uid, items) {
    const starred = starredAt(uid, 'album', items)
    return items.map((a) => ({
      id: `al-${a.id}`, parent: a.artistId ? `ar-${a.artistId}` : undefined, isDir: true, name: a.title, title: a.title, album: a.title,
      artist: a.artist || '', artistId: a.artistId ? `ar-${a.artistId}` : undefined, displayArtist: a.artist || '', artists: people(a),
      coverArt: cover(uid, 'al', a.id), songCount: a.trackCount, duration: Math.round(a.duration || 0), created: iso(a.addedAt),
      year: a.year ?? undefined, genre: a.genre || undefined, genres: a.genre ? [{ name: a.genre }] : [], starred: starred(a), mediaType: 'album'
    }))
  }

  function artists(uid, items) {
    const starred = starredAt(uid, 'artist', items)
    // The note tells artists with the same name apart.
    return items.map((a) => ({ id: `ar-${a.id}`, name: a.note ? `${a.name} (${a.note})` : a.name, coverArt: cover(uid, 'ar', a.id), albumCount: a.albumCount, starred: starred(a) }))
  }

  const singlesAlbum = (uid, artist) => ({
    id: `as-${artist.id}`, parent: `ar-${artist.id}`, isDir: true, name: SINGLES, title: SINGLES, album: SINGLES, artist: artist.name, artistId: `ar-${artist.id}`,
    displayArtist: artist.name, artists: [{ id: `ar-${artist.id}`, name: artist.name }], coverArt: cover(uid, 'ar', artist.id), songCount: artist.singles.length,
    duration: Math.round(artist.singles.reduce((sum, t) => sum + (t.duration || 0), 0)), created: iso(Math.max(...artist.singles.map((t) => t.addedAt || 0))), mediaType: 'album'
  })

  const playlist = (uid, p) => ({
    id: `pl-${p.id}`, name: p.name, comment: p.description || undefined, owner: q('SELECT username FROM users WHERE id = ?').get(p.owner.id)?.username, public: p.isPublic, readonly: !p.editable,
    songCount: p.trackCount, duration: Math.round(p.duration || 0), created: iso(p.createdAt), changed: iso(p.updatedAt), coverArt: cover(uid, 'pl', p.id)
  })

  function loadArtist(uid, id) {
    const artist = catalog.getArtist(id, uid)
    if (!artist) throw notFound()
    const own = albums(uid, [...new Map([...artist.albums, ...artist.appearsOn].map((a) => [a.id, a])).values()])
    if (artist.singles.length) own.push(singlesAlbum(uid, artist))
    return { ...artists(uid, [artist])[0], albumCount: own.length, album: own }
  }

  function loadAlbum(uid, value) {
    const { kind, id } = parseId(value, ['album', 'singles'])
    if (kind === 'singles') {
      const artist = catalog.getArtist(id, uid)
      if (!artist?.singles.length) throw notFound()
      return { ...singlesAlbum(uid, artist), song: songs(uid, artist.singles) }
    }
    const album = catalog.getAlbum(id, uid)
    if (!album) throw notFound()
    return { ...albums(uid, [album])[0], song: songs(uid, album.tracks) }
  }

  function index(uid) {
    const groups = new Map()
    for (const artist of artists(uid, pages((page) => catalog.listArtists({ ...page, userId: uid })))) {
      const first = [...artist.name.trim()][0] || '#'
      const letter = /\p{L}/u.test(first) ? first.toUpperCase() : '#'
      groups.set(letter, [...(groups.get(letter) || []), artist])
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, artist]) => ({ name, artist }))
  }

  const ALBUM_LISTS = { random: 'random', newest: 'recent', frequent: 'frequent', recent: 'played', alphabeticalByName: 'alpha', alphabeticalByArtist: 'artist' }

  function albumList(uid, a) {
    if (!a.type) throw new ApiError(10, 'Required parameter is missing: type.')
    let options = { sort: ALBUM_LISTS[a.type] }
    if (a.type === 'starred') options = { sort: 'recent', favorites: true }
    else if (a.type === 'byGenre') options = { sort: 'alpha', genre: a.genre || ' ' }
    else if (a.type === 'byYear') {
      const [from, to] = [Number(a.fromYear) || 0, Number(a.toYear) || 9999]
      options = { sort: from > to ? 'year' : 'oldest', fromYear: Math.min(from, to), toYear: Math.max(from, to) }
    } else if (!options.sort) return [] // "highest": there are no ratings here
    return albums(uid, pages((page) => catalog.listAlbums({ ...options, ...page, userId: uid }), count(a.size, 10), count(a.offset, 0, Infinity)))
  }

  // An empty search gives everything, page by page: apps copy the library so.
  function search(uid, a) {
    const query = String(a.query ?? '').replace(/^["*\s]+|["*\s]+$/g, '')
    const want = { artist: [count(a.artistCount, 20), count(a.artistOffset, 0, Infinity)], album: [count(a.albumCount, 20), count(a.albumOffset, 0, Infinity)], song: [count(a.songCount, 20), count(a.songOffset, 0, Infinity)] }
    let found
    if (query) {
      const most = Math.max(...Object.values(want).map(([n, from]) => n + from))
      const all = most ? catalog.search(query, { limit: most, userId: uid }) : { artists: [], albums: [], tracks: [] }
      const part = (items, [n, from]) => items.slice(from, from + n)
      found = { artists: part(all.artists, want.artist), albums: part(all.albums, want.album), tracks: part(all.tracks, want.song) }
    } else {
      found = {
        artists: pages((page) => catalog.listArtists({ ...page, userId: uid }), ...want.artist),
        albums: pages((page) => catalog.listAlbums({ sort: 'alpha', ...page, userId: uid }), ...want.album),
        tracks: pages((page) => catalog.listTracks({ sort: 'alpha', ...page, userId: uid }), ...want.song)
      }
    }
    return { artist: artists(uid, found.artists), album: albums(uid, found.albums), song: songs(uid, found.tracks) }
  }

  const starred = (uid) => ({
    artist: artists(uid, pages((page) => catalog.listArtists({ favorites: true, ...page, userId: uid }))),
    album: albums(uid, pages((page) => catalog.listAlbums({ favorites: true, ...page, userId: uid }))),
    song: songs(uid, pages((page) => catalog.listTracks({ favorites: true, ...page, userId: uid })))
  })

  function star(uid, a, value) {
    const items = [...list(a.id), ...list(a.albumId), ...list(a.artistId)].map((id) => parseId(id, ['track', 'album', 'artist']))
    if (!items.length) throw new ApiError(10, 'Required parameter is missing: id.')
    for (const { kind, id } of items) catalog.setFavorite(uid, kind, id, value)
    return {}
  }

  function similar(uid, a) {
    const { kind, id } = parseId(a.id)
    const seeds = kind === 'track' ? [id] : kind === 'album' ? catalog.getAlbum(id, uid)?.tracks.map((t) => t.id) : kind === 'playlist' ? [] : catalog.getArtist(id, uid)?.topTracks.map((t) => t.id)
    if (!seeds) throw notFound()
    return { song: songs(uid, catalog.similarTracks(uid, { seedIds: seeds, limit: count(a.count, 50, 200), radio: true })) }
  }

  const loadPlaylist = (uid, value) => {
    const found = catalog.getPlaylist(parseId(value, ['playlist']).id, uid)
    return { ...playlist(uid, found), entry: songs(uid, found.tracks) }
  }

  // ---- methods: (user id, arguments, account row) → the answer ---------------

  const methods = {
    ping: () => ({}),
    getLicense: () => ({ license: { valid: true } }),
    tokenInfo: (_uid, _a, account) => ({ tokenInfo: { username: account.username } }),
    getUser: (uid, a, account) => {
      if (a.username && String(a.username).toLowerCase() !== account.username.toLowerCase()) throw new ApiError(50, 'Only your own account can be read.')
      const off = Object.fromEntries(['settings', 'upload', 'coverArt', 'comment', 'podcast', 'jukebox', 'share', 'videoConversion'].map((role) => [`${role}Role`, false]))
      return { user: { username: account.username, scrobblingEnabled: true, adminRole: auth.getUser(uid)?.role === 'admin', downloadRole: true, playlistRole: true, streamRole: true, ...off, folder: [1] } }
    },
    getMusicFolders: () => ({ musicFolders: { musicFolder: [{ id: 1, name: getConfig().serverName }] } }),
    getIndexes: (uid) => ({ indexes: { lastModified: Date.now(), ignoredArticles: '', index: index(uid) } }),
    getArtists: (uid) => ({ artists: { ignoredArticles: '', index: index(uid) } }),
    getMusicDirectory: (uid, a) => {
      const { kind, id } = parseId(a.id, ['artist', 'album', 'singles'])
      if (kind === 'artist') {
        const { album, ...artist } = loadArtist(uid, id)
        return { directory: { id: artist.id, name: artist.name, starred: artist.starred, child: album } }
      }
      const { song, ...album } = loadAlbum(uid, a.id)
      return { directory: { id: album.id, parent: album.parent, name: album.name, starred: album.starred, child: song } }
    },
    getArtist: (uid, a) => ({ artist: loadArtist(uid, parseId(a.id, ['artist']).id) }),
    getAlbum: (uid, a) => ({ album: loadAlbum(uid, a.id) }),
    getSong: (uid, a) => {
      const track = catalog.getTrack(trackId(a.id), uid)
      if (!track) throw notFound()
      return { song: songs(uid, [track])[0] }
    },
    getGenres: (uid) => ({ genres: { genre: catalog.listGenres({ limit: 500, userId: uid }).map((g) => ({ value: g.name, songCount: g.trackCount, albumCount: g.albumCount })) } }),
    getAlbumList: (uid, a) => ({ albumList: { album: albumList(uid, a) } }),
    getAlbumList2: (uid, a) => ({ albumList2: { album: albumList(uid, a) } }),
    getRandomSongs: (uid, a) => ({ randomSongs: { song: songs(uid, catalog.listTracks({ sort: 'random', limit: count(a.size, 10, 500) || 1, genre: a.genre, fromYear: a.fromYear, toYear: a.toYear, userId: uid })) } }),
    getSongsByGenre: (uid, a) => ({ songsByGenre: { song: songs(uid, pages((page) => catalog.listTracks({ sort: 'artist', genre: a.genre || ' ', ...page, userId: uid }), count(a.count, 10), count(a.offset, 0, Infinity))) } }),
    getStarred: (uid) => ({ starred: starred(uid) }),
    getStarred2: (uid) => ({ starred2: starred(uid) }),
    star: (uid, a) => star(uid, a, true),
    unstar: (uid, a) => star(uid, a, false),
    search2: (uid, a) => ({ searchResult2: search(uid, a) }),
    search3: (uid, a) => ({ searchResult3: search(uid, a) }),
    getSimilarSongs: (uid, a) => ({ similarSongs: similar(uid, a) }),
    getSimilarSongs2: (uid, a) => ({ similarSongs2: similar(uid, a) }),
    getTopSongs: (uid, a) => {
      const row = q('SELECT id FROM artists WHERE name = ? COLLATE NOCASE LIMIT 1').get(String(a.artist || ''))
      return { topSongs: { song: songs(uid, (row && catalog.getArtist(row.id, uid)?.topTracks.slice(0, count(a.count, 50))) || []) } }
    },
    getArtistInfo: () => ({ artistInfo: {} }),
    getArtistInfo2: () => ({ artistInfo2: {} }),
    getAlbumInfo: () => ({ albumInfo: {} }),
    getAlbumInfo2: () => ({ albumInfo: {} }),

    getPlaylists: (uid) => ({ playlists: { playlist: catalog.listPlaylists(uid).map((p) => playlist(uid, p)) } }),
    getPlaylist: (uid, a) => ({ playlist: loadPlaylist(uid, a.id) }),
    createPlaylist: (uid, a) => {
      const trackIds = list(a.songId).map(trackId)
      if (!a.playlistId) return { playlist: loadPlaylist(uid, `pl-${catalog.createPlaylist(uid, { name: a.name, trackIds }).id}`) }
      const { id } = parseId(a.playlistId, ['playlist'])
      catalog.editPlaylistTracks(id, uid, { add: trackIds, replace: true })
      if (a.name) catalog.updatePlaylist(id, uid, { name: a.name })
      return { playlist: loadPlaylist(uid, a.playlistId) }
    },
    updatePlaylist: (uid, a) => {
      const { id } = parseId(a.playlistId, ['playlist'])
      const [add, remove] = [list(a.songIdToAdd).map(trackId), list(a.songIndexToRemove).map(Number)]
      if (add.length || remove.length) catalog.editPlaylistTracks(id, uid, { add, remove })
      if (a.name !== undefined || a.comment !== undefined || a.public !== undefined) {
        catalog.updatePlaylist(id, uid, { name: a.name || undefined, description: a.comment, isPublic: a.public === undefined ? undefined : flag(a.public) })
      }
      return {}
    },
    deletePlaylist: (uid, a) => { catalog.deletePlaylist(parseId(a.id, ['playlist']).id, uid); return {} },

    scrobble: (uid, a) => {
      // submission=false only says that a song has started.
      if (a.submission !== undefined && !flag(a.submission)) return {}
      const times = list(a.time)
      list(a.id).forEach((value, i) => {
        const track = catalog.getTrack(trackId(value), uid)
        if (!track) throw notFound()
        const playedMs = Math.round((track.duration || 0) * 1000)
        const started = Number(times[i])
        recordPlay(uid, { trackId: track.id, playedMs, completed: true, context: 'subsonic', ...(started > 0 ? { playedAt: started + playedMs } : {}) })
      })
      return {}
    },
    getPlayQueue: (uid, _a, account) => {
      const saved = subsonic.loadQueue(account)
      if (!saved) return {}
      return { playQueue: { current: saved.current, position: saved.position, username: account.username, changed: iso(saved.changed), changedBy: saved.client, entry: songs(uid, catalog.getTracksByIds(saved.ids, uid)) } }
    },
    savePlayQueue: (uid, a) => {
      const ids = list(a.id).map(trackId).slice(0, PAGE)
      subsonic.saveQueue(uid, ids.length ? { ids, current: a.current ? `tr-${trackId(a.current)}` : undefined, position: count(a.position, 0, Number.MAX_SAFE_INTEGER), changed: Date.now(), client: String(a.c || '').slice(0, 60) } : null)
      return {}
    },

    getLyrics: async (uid, a) => {
      const wanted = catalog.search(`${a.artist || ''} ${a.title || ''}`, { limit: 1, userId: uid }).tracks[0]
      const found = wanted && await lyrics.getLyrics(catalog.getTrackRow(wanted.id, uid))
      return { lyrics: found ? { artist: wanted.artist, title: wanted.title, value: found.plain } : {} }
    },
    getLyricsBySongId: async (uid, a) => {
      const row = catalog.getTrackRow(trackId(a.id), uid)
      if (!row) throw notFound()
      const found = await lyrics.getLyrics(row)
      if (!found) return { lyricsList: { structuredLyrics: [] } }
      const line = found.synced ? found.lines.map((l) => ({ start: l.timeMs, value: l.text })) : found.plain.split('\n').map((value) => ({ value }))
      return { lyricsList: { structuredLyrics: [{ lang: 'xxx', synced: found.synced, displayArtist: row.artist_name, displayTitle: row.title, line }] } }
    },

    getScanStatus: (uid) => ({ scanStatus: { scanning: Boolean(scanner.getStatus().running), count: catalog.getStats(uid).tracks } }),
    startScan: (uid) => {
      if (auth.getUser(uid)?.role !== 'admin') throw new ApiError(50, 'Only administrators can start a scan.')
      scanner.requestScan('all').catch(() => {})
      return methods.getScanStatus(uid)
    },
    // Things that do not exist here; apps ask for them when they start.
    getNowPlaying: () => ({ nowPlaying: { entry: [] } }),
    getBookmarks: () => ({ bookmarks: { bookmark: [] } }),
    getPodcasts: () => ({ podcasts: { channel: [] } }),
    getNewestPodcasts: () => ({ newestPodcasts: { episode: [] } }),
    getInternetRadioStations: () => ({ internetRadioStations: { internetRadioStation: [] } }),
    getShares: () => ({ shares: { share: [] } }),
    getVideos: () => ({ videos: { video: [] } })
  }

  // What an app asks for in the words of the stream service.
  function streamQuery(track, a) {
    const max = count(a.maxBitRate, 0)
    const format = String(a.format || '').toLowerCase()
    if (format === 'raw') return {}
    if (format) return { format: { ogg: 'opus', oga: 'opus', m4a: 'aac' }[format] || format, bitrate: max || undefined }
    if (!max || (track.bitrate && track.bitrate / 1000 <= max)) return {}
    return { format: max < 128 ? 'opus' : 'mp3', bitrate: max }
  }

  // ---- files: they write the answer themselves -------------------------------

  const files = {
    stream: async (uid, a, req, res) => {
      const track = catalog.getTrackRow(trackId(a.id), uid)
      if (!track) throw notFound()
      await stream.serveTrack(req, res, track, streamQuery(track, a))
    },
    download: async (uid, a, req, res) => {
      const track = catalog.getTrackRow(trackId(a.id), uid)
      const abs = track && libraries.resolveTrackFile(track)
      if (!abs) throw notFound()
      res.attachment(path.basename(abs))
      await stream.serveTrack(req, res, track, {})
    },
    getCoverArt: async (uid, a, _req, res) => {
      const { kind, id } = parseId(a.id)
      const art = await artwork.getArtwork(kind === 'singles' ? 'artist' : kind, id, count(a.size, 1024) || 1024, uid)
      const size = art ? await fs.promises.stat(art.file).then((st) => st.size).catch(() => 0) : 0
      if (!size) throw notFound()
      res.set('Cache-Control', 'private, max-age=3600')
      res.type(art.contentType)
      res.sendFile(art.file, { dotfiles: 'allow', lastModified: true, cacheControl: false }, (err) => { if (err && !res.headersSent) res.status(404).end() })
    }
  }

  // ---- requests --------------------------------------------------------------

  const disabled = (_req, res, next) => (subsonic.enabled() ? next() : res.set('Cache-Control', 'no-store').status(404).json({ error: { code: 'SUBSONIC_OFF', message: 'Access for Subsonic apps is switched off.' } }))
  router.use(networkGate({ getMode }), disabled, rateLimit(3000, 60_000), express.urlencoded({ extended: false, limit: '1mb', parameterLimit: 20_000 }))

  router.all('/:method', async (req, res) => {
    // Web apps from other addresses use this API too. Every request carries
    // its own sign-in and cookies are never read, so any origin may ask.
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' })
    if (req.method === 'OPTIONS') return res.set({ 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, Range' }).status(204).end()
    const a = req.args = { ...req.query, ...(req.body || {}) }
    const name = req.params.method.replace(/\.view$/, '')
    try {
      if (name === 'getOpenSubsonicExtensions') return send(req, res, { openSubsonicExtensions: Object.entries(EXTENSIONS).map(([ext, versions]) => ({ name: ext, versions })) })
      const account = subsonic.signIn(a)
      if (Object.hasOwn(files, name)) return await files[name](account.user_id, a, req, res)
      if (!Object.hasOwn(methods, name)) throw new ApiError(0, `Not supported: ${name}.`)
      send(req, res, await methods[name](account.user_id, a, account))
    } catch (error) {
      if (res.headersSent) return res.destroy()
      let failure = error
      if (error instanceof CatalogError) failure = new ApiError({ 404: 70, 403: 50 }[error.status] ?? 0, error.message)
      else if (!(error instanceof ApiError)) {
        ctx.logger?.warn?.(`⚠️ [player] Subsonic ${String(name).replace(/\W/g, '').slice(0, 40)} failed: ${String(error?.message || error).replace(/[\r\n]+/g, ' ')}`)
        failure = new ApiError(0, 'The request failed.')
      }
      res.removeHeader('Content-Disposition')
      send(req, res, { error: { code: failure.code, message: failure.message } }, 'failed')
    }
  })
  router.use((_req, res) => res.status(404).end())
  return router
}
