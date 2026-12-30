// Smart playlists: a playlist whose songs follow rules ("liked, not played for
// 3 months"). The rules live in playlists.rules; the matching songs are written
// to playlist_tracks like those of any other playlist, so covers, sharing,
// offline copies and older apps need nothing special.

import { normalizeKey } from './scanner.js'
import { visibleSql } from './access.js'

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_RULES = 20
const MAX_SONGS = 1000
const DEFAULT_SONGS = 100
// As in "recently played": skipping through a song is not listening to it.
const HEARD_MS = 30_000

export const SMART_FIELDS = Object.freeze({
  artist: 'text', title: 'text', album: 'text', genre: 'text',
  year: 'number', plays: 'number', minutes: 'number',
  added: 'days', played: 'days',
  liked: 'flag', lossless: 'flag'
})
const OPS = {
  text: ['contains', 'notContains'],
  number: ['atLeast', 'atMost'],
  // "within the last n days" / "not within the last n days" (or never)
  days: ['within', 'notWithin'],
  flag: ['is', 'isNot']
}
const NUMBER_LIMITS = { year: [0, 9999], plays: [0, 1_000_000], minutes: [0, 1440], added: [1, 36_500], played: [1, 36_500] }

const PLAYS = '(SELECT ps.play_count FROM play_stats ps WHERE ps.user_id = $owner AND ps.track_id = t.id)'
const LAST = '(SELECT ps.last_played_at FROM play_stats ps WHERE ps.user_id = $owner AND ps.track_id = t.id)'
const SORTS = {
  // The same order all day, so the page, the queue and offline copies agree.
  // Squared: a sum alone would only start the same order at another song.
  random: '((t.id * 48271 + $seed) % 2147483647) * ((t.id * 48271 + $seed) % 2147483647) % 2147483647, t.id',
  recent: 't.added_at DESC, t.id DESC',
  oldest: 't.added_at, t.id',
  mostPlayed: `${PLAYS} DESC NULLS LAST, t.id`,
  leastPlayed: `COALESCE(${PLAYS}, 0), t.id`,
  longestAgo: `${LAST} ASC NULLS FIRST, t.id`,
  newestYear: 't.year DESC NULLS LAST, t.id',
  artist: 't.artist_name COLLATE NOCASE, t.album_title COLLATE NOCASE, t.disc_no, t.track_no, t.id'
}
export const SMART_SORTS = Object.freeze(Object.keys(SORTS))

/** Cleans rules from a client; throws an Error that names the bad part. */
export function normalizeRules(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Rules must be an object.')
  const list = input.rules ?? []
  if (!Array.isArray(list)) throw new Error('rules must be a list.')
  if (list.length > MAX_RULES) throw new Error(`At most ${MAX_RULES} rules.`)
  const rules = list.map((raw) => {
    const field = String(raw?.field || '')
    const type = Object.hasOwn(SMART_FIELDS, field) ? SMART_FIELDS[field] : null
    if (!type) throw new Error(`Unknown field: ${field.slice(0, 40)}`)
    const op = String(raw.op || '')
    if (!OPS[type].includes(op)) throw new Error(`Unknown comparison for ${field}: ${op.slice(0, 40)}`)
    if (type === 'flag') return { field, op }
    if (type === 'text') {
      const value = String(raw.value ?? '').trim().slice(0, 100)
      if (!normalizeKey(value)) throw new Error(`${field} needs a text.`)
      return { field, op, value }
    }
    const value = Math.floor(Number(raw.value))
    const [min, max] = NUMBER_LIMITS[field]
    if (raw.value === '' || raw.value == null || !Number.isFinite(value) || value < min || value > max) throw new Error(`${field} needs a number from ${min} to ${max}.`)
    return { field, op, value }
  })
  const limit = Math.floor(Number(input.limit))
  return {
    match: input.match === 'any' ? 'any' : 'all',
    rules,
    sort: Object.hasOwn(SORTS, String(input.sort)) ? input.sort : 'random',
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_SONGS) : DEFAULT_SONGS
  }
}

function condition({ field, op, value }, param, now) {
  switch (SMART_FIELDS[field]) {
    case 'text': {
      // The search index holds folded text ("Kırmızı" → "kirmizi").
      const like = `%${normalizeKey(value).replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      const column = `COALESCE((SELECT x.${field} FROM tracks_fts x WHERE x.rowid = t.id), '')`
      return `${column} ${op === 'contains' ? 'LIKE' : 'NOT LIKE'} ${param(like)} ESCAPE '\\'`
    }
    case 'number': {
      const cmp = op === 'atLeast' ? '>=' : '<='
      if (field === 'year') return `(t.year IS NOT NULL AND t.year ${cmp} ${param(value)})`
      if (field === 'minutes') return `t.duration ${cmp} ${param(value * 60)}`
      return `COALESCE(${PLAYS}, 0) ${cmp} ${param(value)}`
    }
    case 'days': {
      const since = param(now - value * DAY_MS)
      if (field === 'added') return `t.added_at ${op === 'within' ? '>=' : '<'} ${since}`
      return `t.id ${op === 'within' ? 'IN' : 'NOT IN'} (SELECT h.track_id FROM play_history h JOIN tracks ht ON ht.id = h.track_id
        WHERE h.user_id = $owner AND h.played_at >= ${since}
          AND (h.played_ms >= ${HEARD_MS} OR (ht.duration > 0 AND h.played_ms >= ht.duration * 500)))`
    }
    default: {
      const flag = field === 'liked'
        ? "EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = $owner AND f.item_type = 'track' AND f.item_id = t.id)"
        : 't.lossless = 1'
      return op === 'is' ? flag : `NOT ${flag}`
    }
  }
}

/** Songs of `owner` that match (id, title, artist_name, duration), in order. */
export function matchingTracks(db, owner, input, { now = Date.now() } = {}) {
  const { match, rules, sort, limit } = normalizeRules(input)
  // Copies of a song are dropped by the caller, so ask for some spare ones.
  const params = { $owner: Number(owner) || 0, $limit: limit * 2 + 50 }
  let n = 0
  const param = (value) => { const name = `$p${n++}`; params[name] = value; return name }
  const where = rules.map((rule) => condition(rule, param, now))
  if (sort === 'random') params.$seed = Math.floor(now / DAY_MS) * 7919
  return db.prepare(`SELECT t.id, t.title, t.artist_name, t.duration FROM tracks t
    WHERE ${visibleSql('t', '$owner')}${where.length ? ` AND (${where.join(match === 'any' ? ' OR ' : ' AND ')})` : ''}
    ORDER BY ${SORTS[sort]} LIMIT $limit`).all(params)
}
