// Artists who share a name ("Ali Baran" from the Black Sea and "Ali Baran"
// from Dersim). Stores mix them up — Deezer keeps both on one profile — so an
// artist id of a store cannot tell them apart. What can is the record label:
// it is in the tags of downloaded files and in every store's album data, so
// the split keeps working whichever store is used (or gone).
//
// Each namesake has an artists row of their own. The first one keeps the
// plain name_key; the others get "<name_key>\x1f<n>", which no name can
// produce. artist_rules decides whose a song or release is, most exact first:
//   release  "<label key>|<release title key>"   one release
//   label    "<label key>"                        everything of a label
//   profile  "deezer:<artist id>"                 a store profile of their own
// Whatever no rule covers belongs to the first artist, but not for sure:
// `sure: false` keeps it from being downloaded without asking.

import { normalizeKey } from './scanner.js'
import { albumBaseKey } from './songKey.js'

export const NAMESAKE_SEP = '\x1f'
export const baseNameKey = (nameKey) => String(nameKey || '').split(NAMESAKE_SEP)[0]
export const nameKeyOf = (name) => baseNameKey(normalizeKey(name))

// "℗ 2026 Baran Müzik", "(P) 2026 Baran Müzik under exclusive license to X"
// → "Baran Müzik".
export function labelFromCopyright(value) {
  const notices = String(value || '').split(/(?=℗|\(P\)|©|\(C\))/i).map((part) => part.trim()).filter(Boolean)
  const phonogram = notices.find((part) => /^(?:℗|\(P\))/i.test(part)) || notices[0] || ''
  return phonogram
    .replace(/^(?:℗|\(P\)|©|\(C\)|\s)+/i, '')
    .replace(/^(?:\d{4}\s*(?:[,&/-]\s*)?)+/, '')
    .replace(/[,;.]?\s*(?:under|distributed|manufactured|marketed|exclusively|a division of|an? .{0,40}company)\b.*$/i, '')
    .trim().slice(0, 200)
}

export function labelKey(label) {
  return normalizeKey(label).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

export const releaseKey = (label, title) => `${labelKey(label)}|${albumBaseKey(title)}`

const shared = new WeakMap()

/** One instance per database (the rules are kept in memory). */
export function namesakesOf(db) {
  if (!shared.has(db)) shared.set(db, createNamesakes(db))
  return shared.get(db)
}

function createNamesakes(db) {
  const stmt = {
    rules: db.prepare('SELECT * FROM artist_rules'),
    byKey: db.prepare('SELECT * FROM artists WHERE name_key = ?'),
    byId: db.prepare('SELECT * FROM artists WHERE id = ?'),
    members: db.prepare('SELECT * FROM artists WHERE name_key = $key OR (name_key > $key || char(31) AND name_key < $key || char(32)) ORDER BY name_key = $key DESC, id'),
    insert: db.prepare('INSERT INTO artists (name, name_key, created_at, note, deezer_id) VALUES (?, ?, ?, ?, ?)'),
    addRule: db.prepare(`INSERT INTO artist_rules (name_key, kind, value, artist_id) VALUES (?, ?, ?, ?)
      ON CONFLICT (name_key, kind, value) DO UPDATE SET artist_id = excluded.artist_id`),
    release: db.prepare('SELECT label, info FROM artist_releases WHERE provider = ? AND release_id = ?'),
    saveRelease: db.prepare(`INSERT INTO artist_releases (provider, release_id, name_key, title_key, label, info) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (provider, release_id) DO UPDATE SET name_key = excluded.name_key, title_key = excluded.title_key, label = excluded.label, info = excluded.info`),
    guess: db.prepare('SELECT DISTINCT guess FROM artist_releases WHERE name_key = ? AND title_key = ? AND guess IS NOT NULL LIMIT 2'),
    saveGuess: db.prepare('UPDATE artist_releases SET guess = ? WHERE provider = ? AND release_id = ?'),
    forgetGuesses: db.prepare('UPDATE artist_releases SET guess = NULL WHERE name_key = ?'),
    labelsOfTitle: db.prepare("SELECT DISTINCT label FROM artist_releases WHERE name_key = ? AND title_key = ? AND label != '' LIMIT 5")
  }
  // name_key → { release: Map, label: Map, profile: Map }
  let groups = null

  function load() {
    if (groups) return groups
    groups = new Map()
    for (const rule of stmt.rules.all()) {
      if (!groups.has(rule.name_key)) groups.set(rule.name_key, { release: new Map(), label: new Map(), profile: new Map() })
      groups.get(rule.name_key)[rule.kind].set(rule.value, rule.artist_id)
    }
    return groups
  }

  const isSplit = (nameKey) => load().has(baseNameKey(nameKey))
  const rulesOf = (nameKey) => load().get(baseNameKey(nameKey)) || null
  const members = (nameKey) => stmt.members.all({ $key: baseNameKey(nameKey) })
  const base = (nameKey) => stmt.byKey.get(baseNameKey(nameKey)) || null
  const row = (id) => stmt.byId.get(Number(id) || 0) || null

  // A file without a label tag: the label of the release with this title,
  // when every known release of that title under this name agrees on it.
  function knownLabel(nameKey, title) {
    const key = albumBaseKey(title)
    if (!key) return ''
    const labels = [...new Map(stmt.labelsOfTitle.all(baseNameKey(nameKey), key).map((r) => [labelKey(r.label), r.label])).values()]
    return labels.length === 1 ? labels[0] : ''
  }

  /**
   * Whose release or song this is: { artistId, sure }. artistId null = the
   * first artist of the name; `guessed`: no rule says so, but the release
   * looks like theirs. null when nobody shares the name.
   */
  function pick(nameKey, { label = '', title = '', profile = null } = {}) {
    const rules = rulesOf(nameKey)
    if (!rules) return null
    const name = label || knownLabel(nameKey, title)
    const id = rules.release.get(releaseKey(name, title)) ??
      (labelKey(name) ? rules.label.get(labelKey(name)) : undefined) ??
      (profile ? rules.profile.get(String(profile)) : undefined)
    if (id != null) return { artistId: id, sure: true }
    // No rule: what the signs of the release say (namesakeGuess.js).
    const guesses = title ? stmt.guess.all(baseNameKey(nameKey), albumBaseKey(title)) : []
    const guess = guesses.length === 1 && row(guesses[0].guess)
    return guess && baseNameKey(guess.name_key) === baseNameKey(nameKey)
      ? { artistId: guess.id, sure: false, guessed: true }
      : { artistId: null, sure: false }
  }

  function create(name, { note = null, deezerId = null, now = Date.now() } = {}) {
    const key = nameKeyOf(name)
    const taken = new Set(members(key).map((m) => m.name_key))
    let n = 2
    while (taken.has(`${key}${NAMESAKE_SEP}${n}`)) n += 1
    return Number(stmt.insert.run(name, `${key}${NAMESAKE_SEP}${n}`, now, note, deezerId).lastInsertRowid)
  }

  function addRule(nameKey, kind, value, artistId) {
    stmt.addRule.run(baseNameKey(nameKey), kind, String(value), Number(artistId))
    groups = null
  }

  // A namesake known only by its store profile (followed from an online page)
  // that nobody follows any more and that has no songs: its rules go, and the
  // name is an ordinary one again when nobody else shares it.
  function dropIdle(artistId) {
    const artist = row(artistId)
    if (!artist || !isSplit(artist.name_key)) return
    const key = baseNameKey(artist.name_key)
    const inUse = db.prepare(`SELECT 1 FROM artist_rules WHERE artist_id = $id AND kind != 'profile'
      UNION SELECT 1 FROM track_artists WHERE artist_id = $id
      UNION SELECT 1 FROM favorites WHERE item_type = 'artist' AND item_id = $id`).get({ $id: artist.id })
    if (inUse) return
    db.prepare('DELETE FROM artist_rules WHERE artist_id = ?').run(artist.id)
    const left = db.prepare('SELECT COUNT(DISTINCT artist_id) AS n FROM artist_rules WHERE name_key = ?').get(key).n
    if (left < 2) db.prepare("DELETE FROM artist_rules WHERE name_key = ? AND kind = 'profile'").run(key)
    groups = null
  }

  return {
    isSplit,
    rulesOf,
    members,
    base,
    row,
    pick,
    create,
    addRule,
    dropIdle,
    knownLabel,
    /** Label of a store release seen before; null = not looked up yet. */
    storedLabel: (provider, id) => stmt.release.get(provider, String(id))?.label ?? null,
    /** { songs, people, genres } of a release; null = not looked up yet. */
    storedInfo(provider, id) {
      try { return JSON.parse(stmt.release.get(provider, String(id))?.info || 'null') } catch { return null }
    },
    rememberRelease(provider, id, name, title, { label = '', songs = [], people = [], genres = [] } = {}) {
      stmt.saveRelease.run(provider, String(id), nameKeyOf(name), albumBaseKey(title), String(label || '').slice(0, 200),
        JSON.stringify({ songs: songs.slice(0, 60), people: people.slice(0, 20), genres: genres.slice(0, 6) }))
    },
    rememberGuess: (provider, id, artistId) => { stmt.saveGuess.run(artistId, provider, String(id)) },
    forgetGuesses: (nameKey) => { stmt.forgetGuesses.run(baseNameKey(nameKey)) },
    /** Rules or rows changed outside (deleted artists cascade to rules). */
    invalidate() { groups = null }
  }
}
