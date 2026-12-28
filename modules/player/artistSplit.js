// "Two artists, one name": what the administrator's dialog shows and saves.
// The releases under the name (library and online) are grouped by record
// label; each label — or a single release of it — is given to one of the
// artists. New songs and releases then follow the same rules by themselves.

import { transaction } from './db.js'
import { createArtistCredits } from './artistCredits.js'
import { namesakesOf, baseNameKey, labelKey, releaseKey } from './namesakes.js'
import { guessNamesakes } from './namesakeGuess.js'
import { albumBaseKey } from './songKey.js'

const MAX_ARTISTS = 6

export class ArtistSplitError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function createArtistSplit(db, { scanner, discovery, onChange = () => {}, onlineEnabled = () => true, logger = console } = {}) {
  const namesakes = namesakesOf(db)
  const credits = createArtistCredits(db)

  function artistOf(id) {
    const row = namesakes.row(id)
    if (!row) throw new ArtistSplitError('NOT_FOUND', 'Artist not found.', 404)
    return row
  }

  const songsOf = (nameKey) => {
    const ids = namesakes.members(nameKey).map((m) => m.id)
    const list = ids.map(() => '?').join(',')
    return db.prepare(`SELECT DISTINCT t.id, t.title, t.album_id, t.album_title, t.label, t.artist_profile, t.year FROM tracks t
      JOIN track_artists ta ON ta.track_id = t.id WHERE ta.artist_id IN (${list}) ORDER BY t.year DESC, t.id`).all(...ids)
  }

  /** The artists of the name and its releases, grouped by record label. */
  async function describe(artistId, { deezerRelease = null, lang = 'en' } = {}) {
    const row = artistOf(artistId)
    const nameKey = baseNameKey(row.name_key)
    await scanner.readLabels(songsOf(nameKey).map((s) => s.id))
    let online = { albums: [], pending: 0 }
    if (onlineEnabled()) {
      try { online = await discovery.nameReleases(row.name, { budgetMs: 8000, info: true }) } catch (error) {
        // Works without the store too, with the library's songs alone.
        logger.debug?.(`[player] releases of ${row.name}: ${error?.message || error}`)
      }
    }
    const members = namesakes.members(nameKey)
    const first = members.find((m) => m.name_key === nameKey)?.id ?? null
    const groups = new Map()
    // Release key → what the automatic division looks at.
    const signs = new Map()
    let focus = null
    const add = ({ label, title, profile = null, ...release }) => {
      const key = labelKey(label)
      const id = releaseKey(label, title)
      if (!groups.has(key)) groups.set(key, { key, names: new Map(), releases: new Map() })
      const group = groups.get(key)
      group.names.set(label, (group.names.get(label) || 0) + 1)
      const there = group.releases.get(id)
      if (there) return Object.assign(there, { library: there.library || release.library, artworkUrl: there.artworkUrl || release.artworkUrl })
      const owner = namesakes.pick(nameKey, { label, title, profile })
      group.releases.set(id, { key: id, title, artistId: owner?.artistId ?? first, sure: Boolean(owner?.sure), ...release })
      return null
    }
    for (const album of online.albums) {
      if (album.label === null) continue
      signs.set(releaseKey(album.label, album.title), { title: album.title, ...namesakes.storedInfo('deezer', album.id) })
      add({ label: album.label, title: album.title, profile: `deezer:${album.providerIds?.deezerArtist}`, year: album.year, artworkUrl: album.artworkUrl, url: album.url, library: false })
      if (deezerRelease && String(album.id) === String(deezerRelease)) focus = { label: labelKey(album.label), release: releaseKey(album.label, album.title) }
    }
    for (const song of songsOf(nameKey)) {
      const title = song.album_title || song.title
      const label = song.label || namesakes.knownLabel(nameKey, title)
      const key = releaseKey(label, title)
      if (!signs.has(key)) signs.set(key, { title, songs: [] })
      signs.get(key).songs = [...(signs.get(key).songs || []), song.title]
      add({ label, title, profile: song.artist_profile, year: song.year, artwork: `track/${song.id}`, library: true })
    }
    const songs = db.prepare('SELECT COUNT(DISTINCT track_id) AS n FROM track_artists WHERE artist_id = ?')
    return {
      name: row.name,
      split: namesakes.isSplit(nameKey),
      artists: members.map((m) => ({ id: m.id, name: m.name, note: m.note || '', photo: !m.no_photo, trackCount: songs.get(m.id).n, first: m.id === first })),
      groups: [...groups.values()].map((g) => {
        const releases = [...g.releases.values()].sort((a, b) => (b.year || 0) - (a.year || 0))
        return { key: g.key, label: [...g.names].sort((a, b) => b[1] - a[1])[0][0], releases }
      }).sort((a, b) => Number(!a.key) - Number(!b.key) || b.releases.length - a.releases.length),
      focus,
      suggestion: online.pending ? null : await suggest(row.name, nameKey, members, groups, signs, lang),
      pending: online.pending
    }
  }

  // An automatic division in two: { releases: { key: 0 | 1 }, check: [keys] },
  // `check`: the ones that could be either's.
  async function suggest(name, nameKey, members, groups, signs, lang) {
    if (members.length > 2) return null
    let profiles = []
    try { profiles = await discovery.profilesOfName(name, lang) } catch (error) {
      logger.debug?.(`[player] store profiles of ${name}: ${error?.message || error}`)
    }
    const byTitle = new Map()
    for (const p of profiles) {
      const key = albumBaseKey(p.title)
      byTitle.set(key, [...new Set([...(byTitle.get(key) || []), p.profile])])
    }
    // Releases without a label stand on their own.
    const units = [...groups.values()].flatMap((g) => {
      const releases = [...g.releases.values()].map((r) => ({ key: r.key, sure: r.sure, artistId: r.artistId, profiles: byTitle.get(albumBaseKey(r.title)) || [], ...signs.get(r.key) }))
      return g.key ? [{ key: g.key, label: g.key, releases }] : releases.map((r) => ({ key: r.key, label: '', releases: [r] }))
    })
    const guess = guessNamesakes(units, { self: nameKey })
    if (!guess) return null
    // Already divided: the side that agrees more with it is the first artist.
    let agree = 0
    for (const unit of units) for (const r of unit.releases) if (r.sure && members.length === 2) agree += (r.artistId === members[guess.groups.get(unit.key)].id) ? 1 : -1
    const out = { releases: {}, check: [] }
    for (const unit of units) {
      for (const r of unit.releases) {
        out.releases[r.key] = agree < 0 ? 1 - guess.groups.get(unit.key) : guess.groups.get(unit.key)
        if (!guess.clear.has(unit.key)) out.check.push(r.key)
      }
    }
    return out
  }

  function cleanNote(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 60) || null
  }

  /**
   * `artists`: [{ ref, id?, note, photo }], the first one is the artist who
   * keeps the page, the follows and everything no rule covers. `labels` and
   * `releases`: { key: ref }.
   */
  function save(artistId, { artists, labels = {}, releases = {} } = {}) {
    const row = artistOf(artistId)
    const nameKey = baseNameKey(row.name_key)
    if (!Array.isArray(artists) || artists.length < 2 || artists.length > MAX_ARTISTS) throw new ArtistSplitError('INVALID_ARTISTS', `Between 2 and ${MAX_ARTISTS} artists are needed.`)
    const before = namesakes.members(nameKey)
    const ids = new Map()
    for (const a of artists) {
      if (!a?.ref || ids.has(String(a.ref))) throw new ArtistSplitError('INVALID_ARTISTS', 'Every artist needs a ref of its own.')
      if (a.id && !before.some((m) => m.id === Number(a.id))) throw new ArtistSplitError('INVALID_ARTISTS', 'Not an artist of this name.')
      ids.set(String(a.ref), a.id ? Number(a.id) : null)
    }
    const given = [...ids.values()].filter(Boolean)
    if (new Set(given).size !== given.length) throw new ArtistSplitError('INVALID_ARTISTS', 'An artist is listed twice.')
    const first = before.find((m) => m.name_key === nameKey)
    if (first && !given.includes(first.id)) throw new ArtistSplitError('INVALID_ARTISTS', 'The first artist of the name must stay.')
    const entries = (map) => Object.entries(map && typeof map === 'object' ? map : {}).map(([key, ref]) => {
      if (!ids.has(String(ref))) throw new ArtistSplitError('INVALID_RULE', 'A release is given to an unknown artist.')
      return [String(key).slice(0, 600), String(ref)]
    })
    const labelRules = entries(labels).filter(([key]) => key)
    const releaseRules = entries(releases)

    atomic(() => {
      const update = db.prepare('UPDATE artists SET note = ?, no_photo = ? WHERE id = ?')
      for (const a of artists) {
        const ref = String(a.ref)
        if (!ids.get(ref)) ids.set(ref, namesakes.create(row.name))
        update.run(cleanNote(a.note), a.photo === false ? 1 : 0, ids.get(ref))
      }
      db.prepare("DELETE FROM artist_rules WHERE name_key = ? AND kind != 'profile'").run(nameKey)
      const byLabel = new Map(labelRules)
      for (const [key, ref] of labelRules) namesakes.addRule(nameKey, 'label', key, ids.get(ref))
      for (const [key, ref] of releaseRules) {
        // A release that goes with its label needs no rule of its own.
        if (byLabel.get(key.split('|')[0]) !== ref) namesakes.addRule(nameKey, 'release', key, ids.get(ref))
      }
      const kept = new Set(ids.values())
      finish(nameKey, before.filter((m) => !kept.has(m.id)))
    })
    changed()
    return { artists: namesakes.members(nameKey).map((m) => ({ id: m.id, name: m.name, note: m.note })) }
  }

  // Everything back to one artist.
  function merge(artistId) {
    const row = artistOf(artistId)
    const nameKey = baseNameKey(row.name_key)
    let id = null
    atomic(() => {
      db.prepare('DELETE FROM artist_rules WHERE name_key = ?').run(nameKey)
      id = credits.ensureArtist(row.name)
      db.prepare('UPDATE artists SET note = NULL, no_photo = 0 WHERE id = ?').run(id)
      finish(nameKey, namesakes.members(nameKey).filter((m) => m.id !== id))
    })
    changed()
    return { artistId: id }
  }

  // Songs and albums move to their artists; removed artists hand their
  // followers to the first one.
  function finish(nameKey, removed) {
    for (const m of removed) db.prepare('DELETE FROM artist_rules WHERE artist_id = ?').run(m.id)
    namesakes.invalidate()
    namesakes.forgetGuesses(nameKey)
    credits.relinkNamesakes(nameKey)
    const first = removed.length ? credits.ensureArtist(removed[0].name) : null
    for (const m of removed) {
      db.prepare(`INSERT OR IGNORE INTO favorites (user_id, item_type, item_id, created_at)
        SELECT user_id, 'artist', ?, created_at FROM favorites WHERE item_type = 'artist' AND item_id = ?`).run(first, m.id)
      db.prepare("DELETE FROM favorites WHERE item_type = 'artist' AND item_id = ?").run(m.id)
      db.prepare('DELETE FROM artist_watch WHERE artist_id = ?').run(m.id)
      db.prepare('DELETE FROM artists WHERE id = ?').run(m.id)
    }
    namesakes.invalidate()
  }

  // Rules read during a change that failed must not stay in memory.
  function atomic(fn) {
    try { return transaction(db, fn) } catch (error) { namesakes.invalidate(); throw error }
  }

  function changed() {
    try { onChange() } catch (error) { logger.debug?.(`[player] after an artist split: ${error?.message || error}`) }
  }

  return { describe, save, merge }
}
