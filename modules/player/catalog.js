import { normalizeKey } from './scanner.js'
import { transaction } from './db.js'
import { NOT_LINKED_ARTIST_SQL } from './artistCredits.js'
import { namesakesOf } from './namesakes.js'
import { visibleSql, uidLiteral } from './access.js'
import { genreKindKey } from './mixes.js'
import { uniqueSongs, songKey, artistCreditKeys, primaryArtistKey } from './songKey.js'
import { matchingTracks, normalizeRules } from './smartPlaylists.js'

export class CatalogError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

// Every catalog query is scoped to the libraries the user ($uid) may see.
const VISIBLE = visibleSql('t', '$uid')
const MAX_LIMIT = 500
const HISTORY_CAP_PER_USER = 20000
const PLAY_THRESHOLD_MS = 30_000
const MAX_PLAYLIST_TRACKS = 10000
// Lists of playlists reuse the songs of a smart one for a moment; opening it
// always works them out again.
const SMART_REFRESH_MS = 60_000

export function clampLimit(value, fallback = 50, max = MAX_LIMIT) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(n, max)
}

export function clampOffset(value) {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

// "id<US>name" of each artist, in credit order, joined with <RS>.
const creditsOf = (trackExpr, role) => `(SELECT group_concat(tc.artist_id || char(31) || ar.name, char(30) ORDER BY tc.position)
  FROM track_artists tc JOIN artists ar ON ar.id = tc.artist_id WHERE tc.track_id = ${trackExpr} AND tc.role = ${role})`

export const TRACK_COLUMNS = `
  t.id, t.title, t.artist_id, t.artist_name, t.album_id, t.album_title, t.album_artist, t.track_no, t.disc_no,
  t.year, t.genre, t.duration, t.bitrate, t.sample_rate, t.bit_depth, t.channels, t.codec, t.container,
  t.lossless, t.has_lyrics, t.rg_track_gain, t.rg_album_gain, t.library_id, t.added_at, t.size,
  ${creditsOf('t.id', 0)} AS credit_artists`

// [{ id, name }] of a song or album with more than one artist, else undefined.
function parseCredits(value) {
  if (!value) return undefined
  const list = String(value).split('\x1e').map((part) => {
    const [id, ...name] = part.split('\x1f')
    return { id: Number(id), name: name.join('\x1f') }
  }).filter((a) => a.id > 0 && a.name)
  return list.length > 1 ? list : undefined
}

const favoriteExpr = (type, idExpr) =>
  `EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = $uid AND f.item_type = '${type}' AND f.item_id = ${idExpr})`

export function serializeTrack(row) {
  if (!row) return null
  return {
    id: row.id,
    title: row.title,
    artist: row.artist_name,
    artistId: row.artist_id,
    // Every artist of "A, B" with their own page (only when there are several).
    artists: parseCredits(row.credit_artists),
    album: row.album_title,
    albumId: row.album_id,
    albumArtist: row.album_artist,
    trackNo: row.track_no,
    discNo: row.disc_no,
    year: row.year,
    genre: row.genre,
    duration: row.duration,
    bitrate: row.bitrate,
    sampleRate: row.sample_rate,
    bitDepth: row.bit_depth,
    channels: row.channels,
    codec: row.codec,
    container: row.container,
    lossless: Boolean(row.lossless),
    hasLyrics: Boolean(row.has_lyrics),
    replayGain: { track: row.rg_track_gain, album: row.rg_album_gain },
    libraryId: row.library_id,
    addedAt: row.added_at,
    size: row.size,
    favorite: Boolean(row.favorite),
    // The song's own cover; the server falls back to its album's cover.
    artwork: `track/${row.id}`,
    ...(row.play_count != null ? { playCount: row.play_count } : {}),
    ...(row.last_played_at != null ? { lastPlayedAt: row.last_played_at } : {})
  }
}

function serializeAlbum(row) {
  if (!row) return null
  return {
    id: row.id,
    title: row.title,
    // The full credit ("A, B"); artistId is its first artist.
    artist: row.album_credit || row.artist_name,
    artistId: row.artist_id,
    artists: parseCredits(row.credit_artists),
    year: row.year,
    genre: row.genre,
    trackCount: row.track_count,
    duration: row.duration,
    lossless: Boolean(row.lossless),
    addedAt: row.added_at,
    favorite: Boolean(row.favorite),
    artwork: `album/${row.id}`
  }
}

function serializeArtist(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    // Tells artists who share a name apart ("Karadeniz").
    ...(row.note ? { note: row.note } : {}),
    trackCount: row.track_count,
    albumCount: row.album_count,
    favorite: Boolean(row.favorite),
    artwork: `artist/${row.id}`
  }
}

const ALBUM_SELECT = `
  SELECT a.id, a.title, a.year, a.genre, ar.id AS artist_id, ar.name AS artist_name, MAX(t.album_artist) AS album_credit,
    ${creditsOf('MIN(t.id)', 1)} AS credit_artists,
    COUNT(t.id) AS track_count, SUM(t.duration) AS duration, MAX(t.added_at) AS added_at, MIN(t.lossless) AS lossless,
    ${favoriteExpr('album', 'a.id')} AS favorite
  FROM albums a
  JOIN artists ar ON ar.id = a.artist_id
  JOIN tracks t ON t.album_id = a.id AND ${VISIBLE}`

// What the user ($uid) played of an album; NULL when nothing.
const albumPlays = (value) => `(SELECT ${value} FROM play_stats ps JOIN tracks pt ON pt.id = ps.track_id
  WHERE pt.album_id = a.id AND ps.user_id = $uid AND ps.play_count > 0)`

const ALBUM_SORTS = {
  recent: 'added_at DESC, a.id DESC',
  alpha: 'a.title COLLATE NOCASE, a.id',
  artist: 'ar.name COLLATE NOCASE, a.year, a.title COLLATE NOCASE',
  year: 'a.year DESC NULLS LAST, a.title COLLATE NOCASE',
  oldest: 'a.year, a.title COLLATE NOCASE',
  frequent: `${albumPlays('SUM(ps.play_count)')} DESC, a.id`,
  played: `${albumPlays('MAX(ps.last_played_at)')} DESC, a.id`,
  random: 'RANDOM()'
}

const TRACK_SORTS = {
  recent: 't.added_at DESC, t.id DESC',
  alpha: 't.title COLLATE NOCASE, t.id',
  artist: 't.artist_name COLLATE NOCASE, t.album_title COLLATE NOCASE, t.disc_no, t.track_no',
  random: 'RANDOM()'
}

// Builds a safe FTS5 MATCH expression: every token must prefix-match.
export function buildFtsQuery(input) {
  const tokens = normalizeKey(input)
    .replace(/["*^:(){}[\]\\]/g, ' ')
    .split(/\s+/)
    .map((tok) => tok.replace(/[^\p{L}\p{N}'-]/gu, ''))
    .filter(Boolean)
    .slice(0, 8)
  if (!tokens.length) return null
  return tokens.map((tok) => `"${tok.replace(/"/g, '')}"*`).join(' AND ')
}

function likePattern(input) {
  return `%${normalizeKey(input).replace(/[\\%_]/g, (c) => `\\${c}`)}%`
}

export function createCatalog(db, { now = () => Date.now() } = {}) {
  const namesakes = namesakesOf(db)
  const q = (sql) => db.prepare(sql)
  const smartRefreshed = new Map()

  // Raw row of a track the user may access (null otherwise).
  function getTrackRow(id, userId) {
    return q(`SELECT t.* FROM tracks t WHERE t.id = $id AND ${VISIBLE}`).get({ $id: Number(id) || 0, $uid: Number(userId) || 0 }) || null
  }

  function getTrack(id, userId) {
    const row = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite FROM tracks t WHERE t.id = $id AND ${VISIBLE}`)
      .get({ $id: Number(id), $uid: Number(userId) || 0 })
    return serializeTrack(row)
  }

  function getTracksByIds(ids, userId) {
    const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_LIMIT)
    if (!list.length) return []
    // Positional parameters only; the numeric user id is inlined after coercion.
    const uid = uidLiteral(userId)
    const stmt = q(`SELECT ${TRACK_COLUMNS}, EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = ${uid} AND f.item_type = 'track' AND f.item_id = t.id) AS favorite
      FROM tracks t WHERE t.id IN (${list.map(() => '?').join(',')}) AND ${visibleSql('t', uid)}`)
    const byId = new Map(stmt.all(...list).map((row) => [row.id, serializeTrack(row)]))
    return list.map((id) => byId.get(id)).filter(Boolean)
  }

  // Adds "from this year to that one" to a list query.
  function yearRange(column, where, params, { fromYear, toYear }) {
    if (Number(fromYear) > 0) { where.push(`${column} >= $fromYear`); params.$fromYear = Number(fromYear) }
    if (Number(toYear) > 0) { where.push(`${column} BETWEEN 1 AND $toYear`); params.$toYear = Number(toYear) }
  }

  function listTracks({ sort = 'recent', limit, offset, genre, artistId, fromYear, toYear, favorites = false, userId } = {}) {
    const where = [VISIBLE]
    const params = { $uid: Number(userId) || 0, $limit: clampLimit(limit), $offset: clampOffset(offset) }
    if (genre) { where.push('t.genre = $genre COLLATE NOCASE'); params.$genre = String(genre) }
    if (artistId) { where.push('(t.artist_id = $artist OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $artist))'); params.$artist = Number(artistId) }
    yearRange('t.year', where, params, { fromYear, toYear })
    if (favorites) where.push(favoriteExpr('track', 't.id'))
    const order = favorites && sort === 'recent'
      ? '(SELECT f.created_at FROM favorites f WHERE f.user_id = $uid AND f.item_type = \'track\' AND f.item_id = t.id) DESC'
      : (TRACK_SORTS[sort] || TRACK_SORTS.recent)
    const rows = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite FROM tracks t
      WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT $limit OFFSET $offset`).all(params)
    return rows.map(serializeTrack)
  }

  function listAlbums({ sort = 'recent', limit, offset, artistId, genre, fromYear, toYear, favorites = false, userId } = {}) {
    const where = []
    const params = { $uid: Number(userId) || 0, $limit: clampLimit(limit), $offset: clampOffset(offset) }
    if (artistId) { where.push('a.artist_id = $artist'); params.$artist = Number(artistId) }
    if (genre) { where.push('a.genre = $genre COLLATE NOCASE'); params.$genre = String(genre) }
    yearRange('a.year', where, params, { fromYear, toYear })
    if (sort === 'frequent' || sort === 'played') where.push(`${albumPlays('1')} IS NOT NULL`)
    if (favorites) where.push(favoriteExpr('album', 'a.id'))
    const rows = q(`${ALBUM_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      GROUP BY a.id ORDER BY ${ALBUM_SORTS[sort] || ALBUM_SORTS.recent} LIMIT $limit OFFSET $offset`).all(params)
    return rows.map(serializeAlbum)
  }

  // Card data only (no song list), e.g. for the search history.
  function albumSummary(id, userId) {
    return serializeAlbum(q(`${ALBUM_SELECT} WHERE a.id = $id GROUP BY a.id`).get({ $id: Number(id), $uid: Number(userId) || 0 }))
  }

  function getAlbum(id, userId) {
    const params = { $id: Number(id), $uid: Number(userId) || 0 }
    const album = q(`${ALBUM_SELECT} WHERE a.id = $id GROUP BY a.id`).get(params)
    if (!album) return null
    const tracks = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite FROM tracks t
      WHERE t.album_id = $id AND ${VISIBLE}
      ORDER BY COALESCE(t.disc_no, 1), COALESCE(t.track_no, 9999), t.title COLLATE NOCASE`).all(params)
    return { ...serializeAlbum(album), tracks: tracks.map(serializeTrack) }
  }

  const ARTIST_BASE = `
    WITH vis AS (SELECT t.id, t.artist_id, t.album_id FROM tracks t WHERE ${VISIBLE}),
    ta AS (
      SELECT artist_id AS aid, id AS tid, album_id FROM vis WHERE artist_id IS NOT NULL
      UNION
      SELECT al.artist_id AS aid, vis.id AS tid, vis.album_id FROM vis JOIN albums al ON al.id = vis.album_id
      UNION
      SELECT tc.artist_id AS aid, vis.id AS tid, vis.album_id FROM vis JOIN track_artists tc ON tc.track_id = vis.id
    )
    SELECT ar.id, ar.name, ar.note, COUNT(DISTINCT ta.tid) AS track_count, COUNT(DISTINCT ta.album_id) AS album_count,
      ${favoriteExpr('artist', 'ar.id')} AS favorite
    FROM artists ar JOIN ta ON ta.aid = ar.id`

  function listArtists({ sort = 'alpha', limit, offset, favorites = false, userId } = {}) {
    const params = { $uid: Number(userId) || 0, $limit: clampLimit(limit, 100), $offset: clampOffset(offset) }
    const order = sort === 'tracks' ? 'track_count DESC, ar.name COLLATE NOCASE' : sort === 'random' ? 'RANDOM()' : 'ar.name COLLATE NOCASE'
    // Followed artists include the ones followed from an online page that
    // have no songs here yet (trackCount 0).
    const rows = favorites
      ? q(`${ARTIST_BASE.replace('FROM artists ar JOIN ta ON ta.aid = ar.id', `FROM favorites f JOIN artists ar ON ar.id = f.item_id LEFT JOIN ta ON ta.aid = ar.id`)}
        WHERE f.user_id = $uid AND f.item_type = 'artist' GROUP BY ar.id ORDER BY ${order} LIMIT $limit OFFSET $offset`).all(params)
      : q(`${ARTIST_BASE} GROUP BY ar.id ORDER BY ${order} LIMIT $limit OFFSET $offset`).all(params)
    return rows.map(serializeArtist)
  }

  function artistSummary(id, userId) {
    return serializeArtist(q(`${ARTIST_BASE} WHERE ar.id = $id GROUP BY ar.id`).get({ $id: Number(id), $uid: Number(userId) || 0 }))
  }

  function getArtist(id, userId) {
    const params = { $id: Number(id), $uid: Number(userId) || 0 }
    const artist = q(`${ARTIST_BASE} WHERE ar.id = $id GROUP BY ar.id`).get(params)
    if (!artist) return null
    const albums = q(`${ALBUM_SELECT} WHERE a.artist_id = $id GROUP BY a.id ORDER BY a.year DESC NULLS LAST, a.title COLLATE NOCASE`).all(params)
    // Albums of others they sing on (also as the second artist of "A, B").
    const appearsOn = q(`${ALBUM_SELECT} WHERE a.artist_id != $id AND a.id IN (SELECT t.album_id FROM tracks t WHERE (t.artist_id = $id OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $id)) AND t.album_id IS NOT NULL)
      GROUP BY a.id ORDER BY a.year DESC NULLS LAST LIMIT 50`).all(params)
    const topTracks = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite,
        COALESCE((SELECT SUM(ps.play_count) FROM play_stats ps WHERE ps.track_id = t.id), 0) AS play_count
      FROM tracks t WHERE (t.artist_id = $id OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $id) OR t.album_id IN (SELECT id FROM albums WHERE artist_id = $id)) AND ${VISIBLE}
      ORDER BY play_count DESC, t.added_at DESC LIMIT 10`).all(params)
    const singles = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite FROM tracks t
      WHERE (t.artist_id = $id OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $id)) AND t.album_id IS NULL AND ${VISIBLE} ORDER BY t.year DESC NULLS LAST, t.added_at DESC LIMIT 200`).all(params)
    // Others with the same name, for a link between their pages.
    const nameKey = q('SELECT name_key FROM artists WHERE id = ?').get(Number(id)).name_key
    const others = namesakes.isSplit(nameKey) ? namesakes.members(nameKey).filter((m) => m.id !== artist.id) : []
    return {
      ...serializeArtist(artist),
      ...(others.length ? { namesakes: others.map((m) => ({ id: m.id, name: m.name, note: m.note })) } : {}),
      albums: albums.map(serializeAlbum),
      appearsOn: appearsOn.map(serializeAlbum),
      topTracks: topTracks.map(serializeTrack),
      singles: singles.map(serializeTrack)
    }
  }

  // Every visible song of an artist: their own tracks and the tracks of
  // their albums (the same set the artist's track count is made of).
  const ARTIST_TRACK_SORTS = {
    album: 't.year DESC NULLS LAST, t.album_title COLLATE NOCASE, COALESCE(t.disc_no, 1), COALESCE(t.track_no, 9999), t.title COLLATE NOCASE',
    alpha: 't.title COLLATE NOCASE, t.id',
    recent: 't.added_at DESC, t.id DESC',
    plays: 'play_count DESC, t.title COLLATE NOCASE'
  }
  function artistTracks(id, userId, { sort = 'album', limit, offset } = {}) {
    const params = { $id: Number(id), $uid: Number(userId) || 0, $limit: clampLimit(limit, MAX_LIMIT), $offset: clampOffset(offset) }
    return q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite,
        COALESCE((SELECT SUM(ps.play_count) FROM play_stats ps WHERE ps.track_id = t.id), 0) AS play_count
      FROM tracks t WHERE (t.artist_id = $id OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $id) OR t.album_id IN (SELECT id FROM albums WHERE artist_id = $id)) AND ${VISIBLE}
      ORDER BY ${ARTIST_TRACK_SORTS[sort] || ARTIST_TRACK_SORTS.album} LIMIT $limit OFFSET $offset`).all(params).map(serializeTrack)
  }

  function search(input, { limit, userId } = {}) {
    const text = String(input || '').trim().slice(0, 200)
    const empty = { tracks: [], albums: [], artists: [] }
    if (!text) return empty
    const max = clampLimit(limit, 20, 100)
    const uid = Number(userId) || 0
    const match = buildFtsQuery(text)
    const tracks = match
      ? q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite
          FROM tracks_fts JOIN tracks t ON t.id = tracks_fts.rowid
          WHERE tracks_fts MATCH $match AND ${VISIBLE}
          ORDER BY bm25(tracks_fts, 10.0, 5.0, 3.0, 2.0, 1.0) LIMIT $limit`).all({ $match: match, $limit: max, $uid: uid })
      : []
    const pattern = likePattern(text)
    const albums = q(`${ALBUM_SELECT} WHERE a.title_key LIKE $p ESCAPE '\\' GROUP BY a.id ORDER BY added_at DESC LIMIT $limit`)
      .all({ $p: pattern, $limit: max, $uid: uid })
    const artists = q(`${ARTIST_BASE} WHERE ar.name_key LIKE $p ESCAPE '\\' GROUP BY ar.id ORDER BY track_count DESC LIMIT $limit`)
      .all({ $p: pattern, $limit: max, $uid: uid })
    return { tracks: tracks.map(serializeTrack), albums: albums.map(serializeAlbum), artists: artists.map(serializeArtist) }
  }

  // The sidebar's library: followed artists and saved albums (newest
  // first) and how many songs the user liked. Playlists come from /playlists.
  function savedItems(userId, { limit } = {}) {
    const params = { $uid: Number(userId) || 0, $limit: clampLimit(limit, 300, 1000) }
    const artists = q(`${ARTIST_BASE.replace('FROM artists ar JOIN ta ON ta.aid = ar.id', 'FROM favorites f JOIN artists ar ON ar.id = f.item_id LEFT JOIN ta ON ta.aid = ar.id')}
      WHERE f.user_id = $uid AND f.item_type = 'artist' GROUP BY ar.id ORDER BY MAX(f.created_at) DESC, ar.id DESC LIMIT $limit`).all(params)
    const albums = q(`${ALBUM_SELECT} WHERE ${favoriteExpr('album', 'a.id')} GROUP BY a.id
      ORDER BY (SELECT f.created_at FROM favorites f WHERE f.user_id = $uid AND f.item_type = 'album' AND f.item_id = a.id) DESC, a.id DESC LIMIT $limit`).all(params)
    const liked = q(`SELECT COUNT(*) AS n FROM favorites f JOIN tracks t ON t.id = f.item_id
      WHERE f.user_id = $uid AND f.item_type = 'track' AND ${VISIBLE}`).get({ $uid: params.$uid })
    return { likedCount: liked.n, artists: artists.map(serializeArtist), albums: albums.map(serializeAlbum) }
  }

  // What the user's own listening says about an artist, album or song
  // (search's top result): plays, last play, their most played song of
  // it, and for an artist the main genres and newest album.
  const INSIGHT_TRACKS = {
    artist: '(t.artist_id = $id OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $id) OR t.album_id IN (SELECT id FROM albums WHERE artist_id = $id))',
    album: 't.album_id = $id',
    track: 't.id = $id'
  }
  function insight(kind, id, userId) {
    const where = INSIGHT_TRACKS[kind]
    if (!where) throw new CatalogError('INVALID_KIND', 'Invalid kind.')
    const params = { $id: Number(id), $uid: Number(userId) || 0 }
    const sum = q(`SELECT COALESCE(SUM(ps.play_count), 0) AS plays, MAX(ps.last_played_at) AS last
      FROM tracks t JOIN play_stats ps ON ps.track_id = t.id AND ps.user_id = $uid
      WHERE ${where} AND ${VISIBLE}`).get(params)
    const out = { kind, id: params.$id, plays: sum.plays, lastPlayedAt: sum.last || null }
    if (kind !== 'track' && sum.plays > 0) {
      const top = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, ps.play_count, ps.last_played_at
        FROM tracks t JOIN play_stats ps ON ps.track_id = t.id AND ps.user_id = $uid
        WHERE ${where} AND ${VISIBLE} AND ps.play_count > 0
        ORDER BY ps.play_count DESC, ps.last_played_at DESC LIMIT 1`).get(params)
      out.topTrack = serializeTrack(top)
    }
    if (kind === 'artist') {
      out.genres = q(`SELECT MIN(t.genre) AS name, COUNT(*) AS n FROM tracks t
        WHERE ${where} AND ${VISIBLE} AND t.genre IS NOT NULL AND t.genre != ''
        GROUP BY t.genre COLLATE NOCASE ORDER BY n DESC LIMIT 2`).all(params).map((row) => row.name)
      out.latestAlbum = serializeAlbum(q(`${ALBUM_SELECT} WHERE a.artist_id = $id GROUP BY a.id
        ORDER BY a.year DESC NULLS LAST, added_at DESC LIMIT 1`).get(params))
    }
    return out
  }

  function listGenres({ limit, userId } = {}) {
    return q(`SELECT t.genre AS name, COUNT(*) AS track_count, COUNT(DISTINCT t.album_id) AS album_count
      FROM tracks t WHERE t.genre IS NOT NULL AND t.genre != '' AND ${VISIBLE}
      GROUP BY t.genre COLLATE NOCASE ORDER BY track_count DESC LIMIT $limit`).all({ $limit: clampLimit(limit, 100), $uid: Number(userId) || 0 })
      .map((row) => ({ name: row.name, trackCount: row.track_count, albumCount: row.album_count }))
  }

  function getStats(userId) {
    const row = q(`SELECT COUNT(*) AS tracks, COALESCE(SUM(t.duration), 0) AS duration, COALESCE(SUM(t.size), 0) AS size,
      COUNT(DISTINCT t.album_id) AS albums, COUNT(DISTINCT t.artist_id) AS artists, SUM(t.lossless) AS lossless
      FROM tracks t WHERE ${VISIBLE}`).get({ $uid: Number(userId) || 0 })
    return {
      tracks: row.tracks,
      albums: row.albums,
      artists: row.artists,
      lossless: row.lossless || 0,
      durationSeconds: Math.round(row.duration),
      sizeBytes: row.size
    }
  }

  // ---- personal data -------------------------------------------------------

  const ITEM_TABLE = { track: 'tracks', album: 'albums', artist: 'artists' }

  function setFavorite(userId, type, itemId, value) {
    if (!ITEM_TABLE[type]) throw new CatalogError('INVALID_FAVORITE_TYPE', 'Invalid favorite type.')
    const id = Number(itemId)
    if (!q(`SELECT 1 FROM ${ITEM_TABLE[type]} WHERE id = ?`).get(id)) throw new CatalogError('NOT_FOUND', 'Item not found.', 404)
    if (value) {
      q('INSERT OR IGNORE INTO favorites (user_id, item_type, item_id, created_at) VALUES (?, ?, ?, ?)').run(Number(userId), type, id, now())
    } else {
      q('DELETE FROM favorites WHERE user_id = ? AND item_type = ? AND item_id = ?').run(Number(userId), type, id)
    }
    return { type, id, favorite: Boolean(value) }
  }

  // Follows an artist by name (from an online page). An artist without songs
  // here gets a row of its own that stays while someone follows it; when its
  // songs arrive later the scanner reuses the row, so the follow carries on.
  // `artistId`: the row, when the page knows it (artists who share a name).
  function followArtistByName(userId, name, value = true, { deezerId = null, artistId = null } = {}) {
    const known = artistId ? namesakes.row(artistId) : null
    const clean = String(known?.name || name || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300)
    const key = normalizeKey(clean)
    if (!key) throw new CatalogError('INVALID_NAME', 'Artist name is required.')
    const profile = /^\d{1,20}$/.test(String(deezerId || '')) ? String(deezerId) : null
    let id = known?.id || artistOfProfile(key, profile)
    if (!id && !value) return { type: 'artist', id: null, favorite: false }
    transaction(db, () => {
      const first = namesakes.base(key)
      if (!id && first) {
        // Another store profile with the name of an artist already here: an
        // artist of their own. From now on the profiles tell them apart.
        id = namesakes.create(clean, { deezerId: profile, now: now() })
        namesakes.addRule(key, 'profile', `deezer:${first.deezer_id}`, first.id)
        namesakes.addRule(key, 'profile', `deezer:${profile}`, id)
      }
      if (!id) id = Number(q('INSERT INTO artists (name, name_key, created_at) VALUES (?, ?, ?)').run(clean, key, now()).lastInsertRowid)
      // Remember which profile was followed: its releases are the ones to watch.
      if (value && profile) q('UPDATE artists SET deezer_id = ? WHERE id = ? AND deezer_id IS NULL').run(profile, id)
    })
    const result = setFavorite(userId, 'artist', id, value)
    if (!value) {
      // Nobody follows it and it has no songs: drop the placeholder row.
      namesakes.dropIdle(id)
      q(`DELETE FROM artists WHERE id = ? AND ${NOT_LINKED_ARTIST_SQL()}`).run(id)
    }
    return result
  }

  // The artist row an online artist (name + Deezer profile) stands for, or
  // null: nobody here has the name, or the one who has it was followed from
  // another profile and is known only through that one.
  function artistOfProfile(nameKey, deezerId = null) {
    const own = deezerId && namesakes.rulesOf(nameKey)?.profile.get(`deezer:${deezerId}`)
    if (own) return own
    const row = namesakes.base(nameKey)
    if (!row) return null
    const other = deezerId && row.deezer_id && row.deezer_id !== String(deezerId)
    if (other && !q('SELECT 1 FROM track_artists WHERE artist_id = ? LIMIT 1').get(row.id) && !namesakes.isSplit(nameKey)) return null
    return row.id
  }

  // playedAt: when it ended, for listens an app sends later.
  function recordPlay(userId, { trackId, playedMs = 0, completed = false, context = '', deviceId = '', playedAt = null } = {}) {
    const track = getTrackRow(trackId, userId)
    if (!track) throw new CatalogError('NOT_FOUND', 'Track not found.', 404)
    const played = Math.max(0, Math.min(Math.floor(Number(playedMs) || 0), 24 * 60 * 60 * 1000))
    const durationMs = (Number(track.duration) || 0) * 1000
    const counted = Boolean(completed) || played >= PLAY_THRESHOLD_MS || (durationMs > 0 && played >= durationMs * 0.5)
    const skipped = !counted
    const ts = playedAt > 0 ? Math.min(playedAt, now()) : now()
    transaction(db, () => {
      q('INSERT INTO play_history (user_id, track_id, played_at, played_ms, completed, context, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(Number(userId), track.id, ts, played, completed ? 1 : 0, String(context || '').slice(0, 120), String(deviceId || '').slice(0, 64))
      q(`INSERT INTO play_stats (user_id, track_id, play_count, skip_count, last_played_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, track_id) DO UPDATE SET
           play_count = play_count + excluded.play_count,
           skip_count = skip_count + excluded.skip_count,
           last_played_at = MAX(COALESCE(last_played_at, 0), excluded.last_played_at)`)
        .run(Number(userId), track.id, counted ? 1 : 0, skipped ? 1 : 0, ts)
      q(`DELETE FROM play_history WHERE user_id = $uid AND id <= (
           SELECT id FROM play_history WHERE user_id = $uid ORDER BY id DESC LIMIT 1 OFFSET ${HISTORY_CAP_PER_USER})`)
        .run({ $uid: Number(userId) })
    })
    return { counted, skipped }
  }

  function recentlyPlayed(userId, { limit } = {}) {
    // Filter each listen before MAX so a quick replay cannot move a song up.
    // Seeking to the end can set completed even after just a few seconds.
    const rows = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, MAX(h.played_at) AS last_played_at
      FROM play_history h JOIN tracks t ON t.id = h.track_id
      WHERE h.user_id = $uid AND ${VISIBLE}
        AND (h.played_ms >= ${PLAY_THRESHOLD_MS} OR (t.duration > 0 AND h.played_ms >= t.duration * 1000 * 0.5))
      GROUP BY t.id ORDER BY last_played_at DESC LIMIT $limit`).all({ $uid: Number(userId), $limit: clampLimit(limit, 30) * 3 })
    // Copies of the same song (one per downloaded playlist) show once.
    return uniqueSongs(rows).slice(0, clampLimit(limit, 30)).map(serializeTrack)
  }

  function mostPlayed(userId, opts = {}) {
    const want = clampLimit(opts.limit, 30)
    return uniqueSongs(mostPlayedRows(userId, { ...opts, limit: want * 3 })).slice(0, want)
  }

  function mostPlayedRows(userId, { limit, sinceMs = null } = {}) {
    const params = { $uid: Number(userId), $limit: clampLimit(limit, 30, 600) }
    if (sinceMs) {
      params.$since = Number(sinceMs)
      return q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, COUNT(*) AS play_count
        FROM play_history h JOIN tracks t ON t.id = h.track_id
        WHERE h.user_id = $uid AND h.played_at >= $since AND ${VISIBLE}
        GROUP BY t.id ORDER BY play_count DESC LIMIT $limit`).all(params).map(serializeTrack)
    }
    return q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, ps.play_count, ps.last_played_at
      FROM play_stats ps JOIN tracks t ON t.id = ps.track_id
      WHERE ps.user_id = $uid AND ps.play_count > 0 AND ${VISIBLE}
      ORDER BY ps.play_count DESC, ps.last_played_at DESC LIMIT $limit`).all(params).map(serializeTrack)
  }

  function recentAlbumsPlayed(userId, { limit } = {}) {
    const ids = q(`SELECT t.album_id AS id, MAX(h.played_at) AS last FROM play_history h JOIN tracks t ON t.id = h.track_id
      WHERE h.user_id = ? AND t.album_id IS NOT NULL GROUP BY t.album_id ORDER BY last DESC LIMIT ?`).all(Number(userId), clampLimit(limit, 12))
    return ids.map((row) => {
      const album = q(`${ALBUM_SELECT} WHERE a.id = $id GROUP BY a.id`).get({ $id: row.id, $uid: Number(userId) })
      return serializeAlbum(album)
    }).filter(Boolean)
  }

  // Tracks the user loved once but has not played for a long time.
  function forgottenFavorites(userId, { limit, olderThanMs = 60 * 24 * 60 * 60 * 1000 } = {}) {
    return q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, ps.play_count, ps.last_played_at
      FROM play_stats ps JOIN tracks t ON t.id = ps.track_id
      WHERE ps.user_id = $uid AND ps.play_count >= 3 AND ps.last_played_at < $cutoff AND ${VISIBLE}
      ORDER BY ps.play_count DESC LIMIT $limit`)
      .all({ $uid: Number(userId), $cutoff: now() - olderThanMs, $limit: clampLimit(limit, 20) }).map(serializeTrack)
  }

  function neverPlayed(userId, { limit } = {}) {
    return q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite FROM tracks t
      WHERE ${VISIBLE} AND NOT EXISTS (SELECT 1 FROM play_stats ps WHERE ps.user_id = $uid AND ps.track_id = t.id)
      ORDER BY RANDOM() LIMIT $limit`).all({ $uid: Number(userId), $limit: clampLimit(limit, 20) }).map(serializeTrack)
  }

  // "Because you listened to X": songs that sit next to X's songs in the
  // same folders (downloaded playlists group similar music) or share X's
  // genre, preferring ones the user has not played much.
  function becauseYouListened(userId, { shelves = 2, limit = 20 } = {}) {
    const uid = Number(userId)
    const recentArtists = q(`SELECT t.artist_id AS id, ar.name, MAX(h.played_at) AS last FROM play_history h
      JOIN tracks t ON t.id = h.track_id JOIN artists ar ON ar.id = t.artist_id
      WHERE h.user_id = $uid AND ${VISIBLE} GROUP BY t.artist_id ORDER BY last DESC LIMIT 6`).all({ $uid: uid })
    const out = []
    const used = new Set()
    for (const artist of recentArtists) {
      if (out.length >= shelves) break
      const dir = "rtrim(x.rel_path, replace(x.rel_path, '/', ''))"
      const rows = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, COALESCE(ps.play_count, 0) AS plays
        FROM tracks t LEFT JOIN play_stats ps ON ps.track_id = t.id AND ps.user_id = $uid
        WHERE ${VISIBLE} AND (t.artist_id IS NULL OR t.artist_id != $artist) AND (
          (t.library_id || ':' || rtrim(t.rel_path, replace(t.rel_path, '/', ''))) IN (
            SELECT x.library_id || ':' || ${dir} FROM tracks x WHERE x.artist_id = $artist AND instr(x.rel_path, '/') > 0)
          OR (t.genre IS NOT NULL AND TRIM(t.genre) != '' AND LOWER(t.genre) NOT IN ('music', 'other', 'unknown') AND t.genre IN (
            SELECT x.genre FROM tracks x WHERE x.artist_id = $artist AND x.genre IS NOT NULL GROUP BY x.genre ORDER BY COUNT(*) DESC LIMIT 1)))
        ORDER BY plays ASC, RANDOM() LIMIT $limit`).all({ $uid: uid, $artist: artist.id, $limit: limit * 3 })
      const items = uniqueSongs(rows.filter((r) => !used.has(r.id))).slice(0, limit)
      if (items.length < 6) continue
      items.forEach((r) => used.add(r.id))
      out.push({ id: `because-${artist.id}`, kind: 'tracks', title: 'becauseYouListened', titleVars: { artist: artist.name }, items: items.map(serializeTrack) })
    }
    return out
  }

  // Library artists whose credit shares a name with one of `names` (a
  // collaboration "A, B" matches A's and B's own songs and vice versa).
  function artistIdsForCredits(names = []) {
    const wanted = new Set(names.flatMap((name) => artistCreditKeys(name)))
    if (!wanted.size) return []
    return q('SELECT id, name FROM artists').all()
      .filter((row) => artistCreditKeys(row.name).some((key) => wanted.has(key)))
      .map((row) => row.id)
  }

  // Every spelling in the library of the seeds' genres. When the seeds have no
  // usable genre, the most common one of the first fallback that has any (the
  // artist's other songs, then related artists).
  function genresLike({ seeds = [], genre = '', fallbacks = [] }) {
    const all = q("SELECT DISTINCT genre FROM tracks WHERE genre IS NOT NULL AND TRIM(genre) != ''").all().map((r) => r.genre)
    const ofSeeds = seeds.length
      ? q('SELECT DISTINCT genre FROM tracks WHERE genre IS NOT NULL AND id IN (SELECT value FROM json_each($ids))').all({ $ids: JSON.stringify(seeds) }).map((r) => r.genre)
      : []
    const kinds = new Set([...ofSeeds, genre].map(genreKindKey).filter(Boolean))
    for (const { artists = [], tracks = [] } of fallbacks) {
      if (kinds.size) break
      const counts = new Map()
      for (const row of q(`SELECT genre, COUNT(*) AS n FROM tracks WHERE genre IS NOT NULL
        AND (artist_id IN (SELECT value FROM json_each($artists)) OR id IN (SELECT value FROM json_each($tracks))) GROUP BY genre`)
        .all({ $artists: JSON.stringify(artists), $tracks: JSON.stringify(tracks) })) {
        const kind = genreKindKey(row.genre)
        if (kind) counts.set(kind, (counts.get(kind) || 0) + row.n)
      }
      const [top] = [...counts].sort((a, b) => b[1] - a[1])
      if (top) kinds.add(top[0])
    }
    return all.filter((name) => kinds.has(genreKindKey(name)))
  }

  // Library songs that fit a set of seed songs: the same artists, also inside
  // collaborations (strongest), related artists / songs an artist radio plays,
  // the same folders (downloaded albums / playlists group similar music) and
  // the same genres. Songs already among the seeds (also as other files of
  // the same song) or excluded are skipped; at most `perArtist` per artist
  // (counted by name, so "Artist" and "ARTIST" saved as two artists share one
  // limit) keeps the list varied, and at most `seedArtistMax` songs come from
  // the seed artists themselves. Within a score, less played songs come
  // first. `radio` draws at random from everything that fits instead: a better
  // match, a song never heard and one not heard this week have better chances.
  // `fill` tops the list up from the rest of the library so a continuation
  // never ends empty. `spread` mixes the seed artists' songs in between the
  // others instead of playing them first.
  function similarTracks(userId, {
    seedIds = [], excludeIds = [], limit = 20, perArtist = 3, artist = '', genre = '',
    relatedArtists = [], boostIds = [], radio = false, fill = false,
    seedArtistMax = Infinity, spread = false
  } = {}) {
    const seeds = [...new Set((seedIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200)
    if (!seeds.length && !artist && !genre && !fill) return []
    const exclude = [...new Set([...seeds, ...(excludeIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)])]
    const seedArtistNames = seeds.length
      ? q(`SELECT DISTINCT artist_name FROM tracks WHERE id IN (SELECT value FROM json_each($seeds))`).all({ $seeds: JSON.stringify(seeds) }).map((r) => r.artist_name)
      : []
    const artistIds = artistIdsForCredits([...seedArtistNames, artist].filter(Boolean))
    const ownArtists = new Set(artistIds)
    const relatedIds = artistIdsForCredits((relatedArtists || []).slice(0, 40)).filter((id) => !ownArtists.has(id))
    const boost = [...new Set((boostIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200)
    const params = {
      $uid: Number(userId) || 0, $seeds: JSON.stringify(seeds), $exclude: JSON.stringify(exclude),
      $limit: clampLimit(limit, 20) * 6, $radio: Number(radio), $week: Date.now() - 7 * 86_400_000,
      $genres: JSON.stringify(genresLike({ seeds, genre, fallbacks: radio ? [{ artists: artistIds }, { artists: relatedIds, tracks: boost }] : [] })),
      $artists: JSON.stringify(artistIds), $related: JSON.stringify(relatedIds), $boost: JSON.stringify(boost),
      $fill: Number(fill),
      // A prolific artist must not use up every candidate row: the per-artist
      // limit below would then leave the list short of other artists.
      $artistRows: Math.max(1, Math.min(Number(perArtist) || 3, 50)) * 4
    }
    const dir = (alias) => `(${alias}.library_id || ':' || rtrim(${alias}.rel_path, replace(${alias}.rel_path, '/', '')))`
    const order = 'pick DESC, CASE WHEN $radio THEN 0 ELSE plays END, RANDOM()'
    const rows = q(`WITH seeds AS (SELECT s.* FROM tracks s WHERE s.id IN (SELECT value FROM json_each($seeds)) AND ${visibleSql('s', '$uid')}),
      scored AS (SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, COALESCE(ps.play_count, 0) AS plays,
        COALESCE(ps.last_played_at, 0) AS heard_at,
        (CASE WHEN t.artist_id IN (SELECT value FROM json_each($artists)) THEN 4
              WHEN t.artist_id IN (SELECT value FROM json_each($related)) OR t.id IN (SELECT value FROM json_each($boost)) THEN 2
              ELSE 0 END
        + CASE WHEN NOT $radio AND instr(t.rel_path, '/') > 0 AND ${dir('t')} IN (SELECT ${dir('seeds')} FROM seeds WHERE instr(seeds.rel_path, '/') > 0) THEN 2 ELSE 0 END
        + CASE WHEN t.genre IN (SELECT value FROM json_each($genres)) THEN (CASE WHEN $radio THEN 2 ELSE 1 END) ELSE 0 END) AS score
      FROM tracks t LEFT JOIN play_stats ps ON ps.track_id = t.id AND ps.user_id = $uid
      WHERE ${VISIBLE} AND t.id NOT IN (SELECT value FROM json_each($exclude)) AND (score > 0 OR $fill)),
      -- Materialized: a song keeps its one random number through all steps.
      drawn AS MATERIALIZED (SELECT scored.*, CASE WHEN NOT $radio THEN score ELSE
          (CASE WHEN score > 0 THEN 10 ELSE 0 END) + score * 0.3 + ABS(RANDOM() % 1000000) / 500000.0
          - (CASE WHEN plays > 0 THEN 0.8 ELSE 0 END) - (CASE WHEN heard_at > $week THEN 1.2 ELSE 0 END) END AS pick
        FROM scored),
      ranked AS (SELECT drawn.*, ROW_NUMBER() OVER (PARTITION BY COALESCE(CAST(artist_id AS TEXT), LOWER(artist_name)) ORDER BY ${order}) AS artist_rank FROM drawn)
      SELECT * FROM ranked WHERE artist_rank <= $artistRows ORDER BY ${order} LIMIT $limit`).all(params)
    const seedSongs = new Set(q(`SELECT t.title, t.artist_name FROM tracks t WHERE t.id IN (SELECT value FROM json_each($exclude)) AND ${VISIBLE}`)
      .all({ $exclude: params.$exclude, $uid: params.$uid }).map((r) => songKey(r.title, r.artist_name)).filter(Boolean))
    const perArtistCount = new Map()
    const max = clampLimit(limit, 20)
    const out = []
    let fromSeedArtists = 0
    for (const row of uniqueSongs(rows)) {
      if (seedSongs.has(songKey(row.title, row.artist_name))) continue
      const artist = primaryArtistKey(row.artist_name) || String(row.artist_id || '')
      if ((perArtistCount.get(artist) || 0) >= perArtist) continue
      const own = ownArtists.has(row.artist_id)
      if (own && fromSeedArtists >= seedArtistMax) continue
      perArtistCount.set(artist, (perArtistCount.get(artist) || 0) + 1)
      if (own) fromSeedArtists++
      out.push(row)
      if (out.length >= max) break
    }
    return (spread ? spreadSeedArtists(out, ownArtists) : out).map(serializeTrack)
  }

  // The seed artists' songs go between the others (never first, evenly
  // spaced) and no artist plays twice in a row when it can be avoided.
  function spreadSeedArtists(rows, ownArtists) {
    const own = rows.filter((row) => ownArtists.has(row.artist_id))
    const others = rows.filter((row) => !ownArtists.has(row.artist_id))
    if (!own.length || !others.length) return rows
    const merged = others.slice()
    const step = (others.length + 1) / (own.length + 1)
    own.forEach((row, i) => merged.splice(Math.min(merged.length, Math.max(1, Math.round(step * (i + 1))) + i), 0, row))
    const keyOf = (row) => primaryArtistKey(row.artist_name) || String(row.artist_id || '')
    const pending = merged
    const left = new Map()
    for (const row of pending) left.set(keyOf(row), (left.get(keyOf(row)) || 0) + 1)
    const result = []
    while (pending.length) {
      const last = result.length ? keyOf(result.at(-1)) : null
      // Keep the order, except when an artist would otherwise be left with
      // back-to-back songs at the end.
      let [crowded, most] = [null, 0]
      for (const [key, n] of left) if (key !== last && n > most) [crowded, most] = [key, n]
      let idx = most * 2 > pending.length ? pending.findIndex((row) => keyOf(row) === crowded) : -1
      if (idx === -1) idx = pending.findIndex((row) => keyOf(row) !== last)
      const [row] = pending.splice(idx === -1 ? 0 : idx, 1)
      left.set(keyOf(row), left.get(keyOf(row)) - 1)
      result.push(row)
    }
    return result
  }

  function topArtistsForUser(userId, { limit, sinceMs = null } = {}) {
    const params = { $uid: Number(userId), $limit: clampLimit(limit, 12), $since: Number(sinceMs) || 0 }
    return q(`SELECT ar.id, ar.name, COUNT(*) AS plays FROM play_history h JOIN tracks t ON t.id = h.track_id
      JOIN artists ar ON ar.id = t.artist_id WHERE h.user_id = $uid AND h.played_at >= $since AND ${VISIBLE}
      GROUP BY ar.id ORDER BY plays DESC LIMIT $limit`).all(params)
      .map((row) => ({ id: row.id, name: row.name, plays: row.plays, artwork: `artist/${row.id}` }))
  }

  // ---- playlists -----------------------------------------------------------

  function serializePlaylist(row, userId) {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      isPublic: Boolean(row.is_public),
      owner: { id: row.user_id, displayName: row.owner_name },
      // editable: songs can be added, removed and moved by hand.
      editable: Number(row.user_id) === Number(userId) && !row.rules,
      ...(row.rules ? { smart: true, owned: Number(row.user_id) === Number(userId) } : {}),
      trackCount: row.track_count,
      duration: row.duration,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      artwork: `playlist/${row.id}`
    }
  }

  const PLAYLIST_SELECT = `
    SELECT p.*, u.display_name AS owner_name,
      (SELECT COUNT(*) FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id WHERE pt.playlist_id = p.id AND ${VISIBLE}) AS track_count,
      (SELECT SUM(t.duration) FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id WHERE pt.playlist_id = p.id AND ${VISIBLE}) AS duration
    FROM playlists p JOIN users u ON u.id = p.user_id`

  function parseRules(row) {
    try { return normalizeRules(JSON.parse(row.rules)) } catch { return null }
  }

  function smartSongs(ownerId, rules) {
    return uniqueSongs(matchingTracks(db, ownerId, rules, { now: now() })).slice(0, rules.limit)
  }

  // Brings the songs of a smart playlist up to date. They follow the likes and
  // listening of its owner, also for others it is shared with.
  function refreshSmart(row, { force = false } = {}) {
    const rules = parseRules(row)
    if (!rules || (!force && now() - (smartRefreshed.get(row.id) || 0) < SMART_REFRESH_MS)) return
    const ids = smartSongs(row.user_id, rules).map((song) => song.id)
    const current = q('SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position, id').all(row.id).map((e) => e.track_id)
    if (ids.length !== current.length || ids.some((id, i) => id !== current[i])) {
      transaction(db, () => {
        q('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(row.id)
        const ins = q('INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)')
        ids.forEach((id, i) => ins.run(row.id, id, i, now()))
      })
    }
    smartRefreshed.set(row.id, now())
  }

  /** How many songs rules would give right now, with the first few. */
  function previewSmart(userId, input) {
    const songs = smartSongs(userId, cleanRules(input))
    return { count: songs.length, duration: songs.reduce((sum, song) => sum + (song.duration || 0), 0), tracks: getTracksByIds(songs.slice(0, 5).map((song) => song.id), userId) }
  }

  function cleanRules(input) {
    try { return normalizeRules(input) } catch (error) { throw new CatalogError('SMART_RULES_INVALID', error.message) }
  }

  function listPlaylists(userId) {
    for (const row of q('SELECT id, user_id, rules FROM playlists WHERE rules IS NOT NULL AND (user_id = ? OR is_public = 1)').all(Number(userId))) refreshSmart(row)
    return q(`${PLAYLIST_SELECT} WHERE p.user_id = $uid OR p.is_public = 1 ORDER BY p.user_id = $uid DESC, p.updated_at DESC`)
      .all({ $uid: Number(userId) }).map((row) => serializePlaylist(row, userId))
  }

  function loadPlaylistRow(id, userId, { write = false } = {}) {
    const row = q(`${PLAYLIST_SELECT} WHERE p.id = $id`).get({ $id: Number(id), $uid: Number(userId) || 0 })
    if (!row || (Number(row.user_id) !== Number(userId) && !row.is_public)) throw new CatalogError('NOT_FOUND', 'Playlist not found.', 404)
    if (write && Number(row.user_id) !== Number(userId)) throw new CatalogError('FORBIDDEN', 'Only the owner can change this playlist.', 403)
    return row
  }

  function loadHandMadeRow(id, userId) {
    const row = loadPlaylistRow(id, userId, { write: true })
    if (row.rules) throw new CatalogError('SMART_PLAYLIST', 'The songs of a smart playlist follow its rules.', 409)
    return row
  }

  function getPlaylist(id, userId) {
    let row = loadPlaylistRow(id, userId)
    if (row.rules) {
      refreshSmart(row, { force: true })
      row = loadPlaylistRow(id, userId)
    }
    const tracks = q(`SELECT ${TRACK_COLUMNS}, ${favoriteExpr('track', 't.id')} AS favorite, pt.id AS entry_id
      FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = $id AND ${VISIBLE} ORDER BY pt.position, pt.id`).all({ $id: row.id, $uid: Number(userId) })
    return { ...serializePlaylist(row, userId), ...(row.rules && Number(row.user_id) === Number(userId) ? { rules: parseRules(row) } : {}), tracks: tracks.map((t) => ({ ...serializeTrack(t), entryId: t.entry_id })) }
  }

  function createPlaylist(userId, { name, description = '', isPublic = false, trackIds = [], rules = null } = {}) {
    const finalName = String(name || '').trim().slice(0, 120)
    if (!finalName) throw new CatalogError('PLAYLIST_NAME_REQUIRED', 'Playlist name is required.')
    const smart = rules ? JSON.stringify(cleanRules(rules)) : null
    const ts = now()
    const id = Number(q('INSERT INTO playlists (user_id, name, description, is_public, created_at, updated_at, rules) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(Number(userId), finalName, String(description || '').slice(0, 1000), isPublic ? 1 : 0, ts, ts, smart).lastInsertRowid)
    if (trackIds?.length && !smart) addPlaylistTracks(id, userId, trackIds)
    return getPlaylist(id, userId)
  }

  // rules: new rules for a smart playlist, or null to keep its present songs
  // as a normal playlist.
  function updatePlaylist(id, userId, { name, description, isPublic, rules } = {}) {
    const row = loadPlaylistRow(id, userId, { write: true })
    const nextName = name !== undefined ? String(name).trim().slice(0, 120) : row.name
    if (!nextName) throw new CatalogError('PLAYLIST_NAME_REQUIRED', 'Playlist name is required.')
    if (rules && !row.rules) throw new CatalogError('NOT_SMART_PLAYLIST', 'Only a smart playlist has rules.', 409)
    const smart = rules === undefined ? row.rules : rules ? JSON.stringify(cleanRules(rules)) : null
    if (row.rules && !smart) refreshSmart(row, { force: true })
    q('UPDATE playlists SET name = ?, description = ?, is_public = ?, rules = ?, updated_at = ? WHERE id = ?').run(
      nextName,
      description !== undefined ? String(description).slice(0, 1000) : row.description,
      isPublic !== undefined ? (isPublic ? 1 : 0) : row.is_public,
      smart,
      now(),
      row.id
    )
    return getPlaylist(row.id, userId)
  }

  function deletePlaylist(id, userId) {
    const row = loadPlaylistRow(id, userId, { write: true })
    q('DELETE FROM playlists WHERE id = ?').run(row.id)
  }

  function addPlaylistTracks(id, userId, trackIds) {
    return editPlaylistTracks(id, userId, { add: (Array.isArray(trackIds) ? trackIds : [trackIds]).slice(0, 1000) })
  }

  // Removes entries by their place in the list (0-based), then adds songs at
  // the end; `replace` starts from an empty list.
  function editPlaylistTracks(id, userId, { add = [], remove = [], replace = false }) {
    const row = loadHandMadeRow(id, userId)
    const ids = add.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    const places = new Set(remove)
    transaction(db, () => {
      if (replace) q('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(row.id)
      else if (places.size) {
        q(`SELECT pt.id FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id WHERE pt.playlist_id = $id AND ${VISIBLE} ORDER BY pt.position, pt.id`)
          .all({ $id: row.id, $uid: Number(userId) }).filter((_, i) => places.has(i)).forEach((entry) => q('DELETE FROM playlist_tracks WHERE id = ?').run(entry.id))
      }
      const count = q('SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS maxpos FROM playlist_tracks WHERE playlist_id = ?').get(row.id)
      if (count.n + ids.length > MAX_PLAYLIST_TRACKS) throw new CatalogError('PLAYLIST_FULL', `A playlist can hold at most ${MAX_PLAYLIST_TRACKS} tracks.`, 409)
      let pos = count.maxpos + 1
      const ins = q('INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)')
      const exists = q(`SELECT 1 FROM tracks t WHERE t.id = ? AND ${visibleSql('t', uidLiteral(userId))}`)
      const ts = now()
      for (const trackId of ids) {
        if (!exists.get(trackId)) continue
        ins.run(row.id, trackId, pos++, ts)
      }
      q('UPDATE playlists SET updated_at = ? WHERE id = ?').run(ts, row.id)
    })
    return getPlaylist(row.id, userId)
  }

  function removePlaylistEntry(id, userId, entryId) {
    const row = loadHandMadeRow(id, userId)
    q('DELETE FROM playlist_tracks WHERE id = ? AND playlist_id = ?').run(Number(entryId), row.id)
    q('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now(), row.id)
    return getPlaylist(row.id, userId)
  }

  // Moves one entry to a new index (0-based) and renumbers positions.
  function movePlaylistEntry(id, userId, entryId, toIndex) {
    const row = loadHandMadeRow(id, userId)
    transaction(db, () => {
      const entries = q('SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position, id').all(row.id).map((e) => e.id)
      const from = entries.indexOf(Number(entryId))
      if (from === -1) throw new CatalogError('NOT_FOUND', 'Playlist entry not found.', 404)
      const [moved] = entries.splice(from, 1)
      const target = Math.max(0, Math.min(Math.floor(Number(toIndex) || 0), entries.length))
      entries.splice(target, 0, moved)
      const upd = q('UPDATE playlist_tracks SET position = ? WHERE id = ?')
      entries.forEach((entry, index) => upd.run(index, entry))
      q('UPDATE playlists SET updated_at = ? WHERE id = ?').run(now(), row.id)
    })
    return getPlaylist(row.id, userId)
  }

  // ---- home ----------------------------------------------------------------

  // Library-based shelves. Online recommendation shelves are merged in by the
  // recommendation layer; empty shelves are dropped by the client.
  function home(userId) {
    const day = 24 * 60 * 60 * 1000
    const recentlyAddedAlbums = listAlbums({ sort: 'recent', limit: 20, userId })
    const shelves = [
      { id: 'recently-played', kind: 'tracks', title: 'recentlyPlayed', items: recentlyPlayed(userId, { limit: 20 }) },
      { id: 'jump-back-in', kind: 'albums', title: 'jumpBackIn', items: recentAlbumsPlayed(userId, { limit: 12 }) },
      { id: 'recently-added', kind: 'albums', title: 'recentlyAdded', items: recentlyAddedAlbums },
      { id: 'new-tracks', kind: 'tracks', title: 'newTracks', items: listTracks({ sort: 'recent', limit: 20, userId }) },
      { id: 'on-repeat', kind: 'tracks', title: 'onRepeat', items: mostPlayed(userId, { limit: 20, sinceMs: now() - 30 * day }) },
      { id: 'all-time-top', kind: 'tracks', title: 'allTimeTop', items: mostPlayed(userId, { limit: 20 }) },
      { id: 'top-artists', kind: 'artists', title: 'topArtists', items: topArtistsForUser(userId, { limit: 12, sinceMs: now() - 90 * day }) },
      { id: 'liked', kind: 'tracks', title: 'likedTracks', items: listTracks({ favorites: true, limit: 20, userId }) },
      { id: 'forgotten', kind: 'tracks', title: 'forgottenFavorites', items: forgottenFavorites(userId, { limit: 20 }) },
      ...becauseYouListened(userId),
      { id: 'never-played', kind: 'tracks', title: 'neverPlayed', items: neverPlayed(userId, { limit: 20 }) },
      { id: 'discover-albums', kind: 'albums', title: 'randomAlbums', items: listAlbums({ sort: 'random', limit: 16, userId }) },
      { id: 'artists', kind: 'artists', title: 'yourArtists', items: listArtists({ sort: 'random', limit: 16, userId }) },
      { id: 'genres', kind: 'genres', title: 'genres', items: listGenres({ limit: 24, userId }) }
    ]
    return { stats: getStats(userId), shelves: shelves.filter((shelf) => shelf.items.length) }
  }

  return {
    similarTracks,
    getTrackRow,
    getTrack,
    getTracksByIds,
    listTracks,
    listAlbums,
    getAlbum,
    albumSummary,
    listArtists,
    getArtist,
    artistSummary,
    followArtistByName,
    artistOfProfile,
    artistTracks,
    search,
    savedItems,
    insight,
    listGenres,
    getStats,
    setFavorite,
    recordPlay,
    recentlyPlayed,
    mostPlayed,
    listPlaylists,
    previewSmart,
    getPlaylist,
    createPlaylist,
    updatePlaylist,
    deletePlaylist,
    addPlaylistTracks,
    editPlaylistTracks,
    removePlaylistEntry,
    movePlaylistEntry,
    home
  }
}
