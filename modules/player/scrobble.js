// Scrobbling: songs a user listened to are also written to their Last.fm or
// ListenBrainz profile. Off until an admin switches it on and a user connects
// an account; until then nothing is stored, sent or scheduled. Songs wait in
// a queue in the database, so nothing is lost while a service is unreachable.

import crypto from 'node:crypto'
import { transaction, getSetting, setSetting } from './db.js'
import { artistCreditNames } from './songKey.js'

export class ScrobbleError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'ScrobbleError'
    this.code = code
    this.status = status
  }
}

export const SCROBBLE_SERVICES = Object.freeze(['listenbrainz', 'lastfm'])
const LISTENBRAINZ = 'https://api.listenbrainz.org/1'
const LASTFM = 'https://ws.audioscrobbler.com/2.0/'
const LASTFM_AUTH = 'https://www.last.fm/api/auth/'
const BATCH = 50
const MAX_QUEUE = 5000
// Last.fm refuses songs that were played more than two weeks ago.
const MAX_AGE_MS = 13 * 24 * 60 * 60 * 1000
const RETRY_MIN_MS = 60_000
const RETRY_MAX_MS = 60 * 60_000
const AUTH_TOKEN_MS = 55 * 60_000

/** The rule of both services: over 30 s long, and half of it or 4 minutes heard. */
export function countsAsScrobble(durationSec, playedMs) {
  const duration = Number(durationSec) || 0
  return duration > 30 && playedMs >= Math.min(duration * 500, 240_000)
}

/** Last.fm's call signature: sorted name+value pairs and the secret, as MD5. */
export function lastfmSignature(params, secret) {
  const text = Object.keys(params).filter((key) => key !== 'format').sort().map((key) => `${key}${params[key]}`).join('')
  return crypto.createHash('md5').update(text + secret, 'utf8').digest('hex')
}

export function createScrobbler({ db, getConfig, version = '', logger = console, fetchImpl = fetch, now = Date.now, delayMs = 3000 } = {}) {
  const q = (sql) => db.prepare(sql)
  const pendingAuth = new Map()
  const abort = new AbortController()
  let timer = null
  let running = null
  let failures = 0
  let stopped = false

  const enabled = () => Boolean(getConfig().scrobblingEnabled)
  const keys = () => getSetting(db, 'lastfm', null) || {}
  const available = (service) => service === 'listenbrainz' || Boolean(keys().apiKey && keys().secret)
  const account = (userId, service) => q('SELECT * FROM scrobble_accounts WHERE user_id = ? AND service = ?').get(Number(userId), service)

  function requireService(service) {
    if (!enabled()) throw new ScrobbleError('SCROBBLE_OFF', 'Scrobbling is switched off on this server.', 409)
    if (!SCROBBLE_SERVICES.includes(service)) throw new ScrobbleError('NOT_FOUND', 'Unknown service.', 404)
    if (!available(service)) throw new ScrobbleError('LASTFM_NOT_SET_UP', 'The admin has not entered a Last.fm API key.', 409)
  }

  // ---- the services ------------------------------------------------------------

  // kind: 'auth' (the user has to connect again), 'invalid' (never accepted),
  // 'later' (try again).
  const failure = (kind, message) => Object.assign(new Error(message), { kind })

  async function request(url, options) {
    let res
    try {
      res = await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]) })
    } catch (error) { throw failure('later', error?.message || 'unreachable') }
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function listenbrainz(path, token, payload = null) {
    const { status, body } = await request(`${LISTENBRAINZ}${path}`, {
      method: payload ? 'POST' : 'GET',
      headers: { Authorization: `Token ${token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {})
    })
    if (status === 200 && body) return body
    throw failure(status === 401 || status === 403 ? 'auth' : status === 400 || status === 413 ? 'invalid' : 'later', body?.error || `HTTP ${status}`)
  }

  async function lastfm(method, params = {}, own = keys()) {
    const all = { ...params, method, api_key: own.apiKey }
    const { status, body } = await request(LASTFM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...all, api_sig: lastfmSignature(all, own.secret), format: 'json' }).toString()
    })
    if (body && !body.error && status === 200) return body
    const code = Number(body?.error) || 0
    // 4/9: session, 14/15: sign-in token, 10/13/26: the server's API key, 6: bad song.
    const kind = code === 4 || code === 9 ? 'auth' : code === 14 || code === 15 ? 'token' : code === 10 || code === 13 || code === 26 ? 'key' : code === 6 ? 'invalid' : 'later'
    throw failure(kind, body?.message || `HTTP ${status}`)
  }

  function send(acc, songs) {
    if (acc.service === 'listenbrainz') {
      return listenbrainz('/submit-listens', acc.secret, {
        listen_type: songs.length === 1 ? 'single' : 'import',
        payload: songs.map((s) => ({
          listened_at: s.listenedAt,
          track_metadata: {
            artist_name: s.artist,
            track_name: s.title,
            ...(s.album ? { release_name: s.album } : {}),
            additional_info: { duration_ms: Math.round(s.duration * 1000), media_player: 'Gharmonize Player', submission_client: 'Gharmonize', ...(version ? { submission_client_version: version } : {}) }
          }
        }))
      })
    }
    const params = { sk: acc.secret }
    songs.forEach((s, i) => {
      // Last.fm has a page per artist, so "A, B" goes to the first one.
      params[`artist[${i}]`] = artistCreditNames(s.artist)[0] || s.artist
      params[`track[${i}]`] = s.title
      params[`timestamp[${i}]`] = String(s.listenedAt)
      params[`duration[${i}]`] = String(Math.round(s.duration))
      if (s.album) params[`album[${i}]`] = s.album
    })
    return lastfm('track.scrobble', params)
  }

  // ---- queue -------------------------------------------------------------------

  function schedule(ms) {
    if (stopped || timer) return
    timer = setTimeout(() => { timer = null; flush().catch(() => {}) }, ms)
    timer.unref?.()
  }

  /** Called for every play; costs nothing while scrobbling is off. */
  function record(userId, trackId, playedMs, endedAt = now()) {
    if (!enabled()) return 0
    const accounts = q("SELECT service FROM scrobble_accounts WHERE user_id = ? AND error = ''").all(Number(userId))
    if (!accounts.length) return 0
    const track = q('SELECT title, artist_name, album_title, duration FROM tracks WHERE id = ?').get(Number(trackId))
    const played = Math.max(0, Number(playedMs) || 0)
    if (!track?.title || !track.artist_name || !countsAsScrobble(track.duration, played)) return 0
    const song = JSON.stringify({ title: track.title, artist: track.artist_name, album: track.album_title || '', duration: track.duration })
    const listenedAt = Math.floor((Math.min(endedAt, now()) - Math.min(played, track.duration * 1000)) / 1000)
    for (const { service } of accounts) {
      q('INSERT INTO scrobble_queue (user_id, service, song, listened_at) VALUES (?, ?, ?, ?)').run(Number(userId), service, song, listenedAt)
    }
    schedule(delayMs)
    return accounts.length
  }

  function trim() {
    q('DELETE FROM scrobble_queue WHERE listened_at < ?').run(Math.floor((now() - MAX_AGE_MS) / 1000))
    q('DELETE FROM scrobble_queue WHERE id <= (SELECT id FROM scrobble_queue ORDER BY id DESC LIMIT 1 OFFSET ?)').run(MAX_QUEUE)
  }

  /** Sends what waits; true when nothing is left to try again. */
  async function sendAccount(acc) {
    let size = BATCH
    for (;;) {
      if (stopped || !enabled()) return true
      const rows = q('SELECT * FROM scrobble_queue WHERE user_id = ? AND service = ? ORDER BY listened_at, id LIMIT ?').all(acc.user_id, acc.service, size)
      if (!rows.length) return true
      const done = () => transaction(db, () => { for (const row of rows) q('DELETE FROM scrobble_queue WHERE id = ?').run(row.id) })
      try {
        await send(acc, rows.map((row) => ({ ...JSON.parse(row.song), listenedAt: row.listened_at })))
        if (stopped) return true
        done()
        size = Math.min(BATCH, size * 2)
      } catch (error) {
        if (stopped) return true
        if (error.kind === 'auth') {
          // Only if it is still the same account that failed.
          q("UPDATE scrobble_accounts SET error = 'AUTH' WHERE user_id = ? AND service = ? AND secret = ?").run(acc.user_id, acc.service, acc.secret)
          return true
        }
        if (error.kind === 'invalid') {
          // One bad song spoils a whole batch: find it by sending them singly.
          if (rows.length > 1) size = 1
          else done()
          continue
        }
        logger.warn?.(`⚠️ [player] ${acc.service} scrobbling failed, will retry: ${error.message}`)
        return false
      }
    }
  }

  function flush() {
    running ||= (async () => {
      if (stopped || !enabled()) return
      trim()
      let ok = true
      for (const acc of q("SELECT * FROM scrobble_accounts WHERE error = ''").all()) {
        if (acc.service === 'lastfm' && !available('lastfm')) continue
        if (!await sendAccount(acc)) ok = false
      }
      failures = ok ? 0 : failures + 1
      if (!ok) schedule(Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS))
    })().finally(() => { running = null })
    return running
  }

  /** After a start or when the switch was turned on: send what still waits. */
  function kick() {
    if (enabled() && q('SELECT 1 FROM scrobble_queue LIMIT 1').get()) schedule(delayMs)
  }

  // ---- accounts ----------------------------------------------------------------

  function status(userId) {
    if (!enabled()) return { enabled: false, services: [] }
    return {
      enabled: true,
      services: SCROBBLE_SERVICES.map((service) => {
        const acc = account(userId, service)
        return {
          service,
          available: available(service),
          connected: Boolean(acc),
          username: acc?.username || '',
          error: acc?.error || null,
          waiting: acc ? q('SELECT COUNT(*) AS n FROM scrobble_queue WHERE user_id = ? AND service = ?').get(Number(userId), service).n : 0
        }
      })
    }
  }

  function save(userId, service, username, secret) {
    transaction(db, () => {
      // Songs that wait belong to the account they were played with.
      const before = account(userId, service)
      if (before && before.username !== username) q('DELETE FROM scrobble_queue WHERE user_id = ? AND service = ?').run(Number(userId), service)
      q(`INSERT INTO scrobble_accounts (user_id, service, username, secret, error, created_at) VALUES (?, ?, ?, ?, '', ?)
         ON CONFLICT(user_id, service) DO UPDATE SET username = excluded.username, secret = excluded.secret, error = ''`)
        .run(Number(userId), service, username, secret, now())
    })
    kick()
    return status(userId)
  }

  const unreachable = () => new ScrobbleError('SCROBBLE_UNREACHABLE', 'The service cannot be reached right now.', 502)

  async function connectListenBrainz(userId, token) {
    requireService('listenbrainz')
    const secret = String(token || '').trim()
    if (!/^[\w-]{8,100}$/.test(secret)) throw new ScrobbleError('SCROBBLE_TOKEN_INVALID', 'This is not a valid token.')
    let result
    try { result = await listenbrainz('/validate-token', secret) } catch (error) {
      if (error.kind === 'later') throw unreachable()
    }
    if (!result?.valid || !result.user_name) throw new ScrobbleError('SCROBBLE_TOKEN_INVALID', 'This is not a valid token.')
    return save(userId, 'listenbrainz', String(result.user_name), secret)
  }

  function lastfmFailure(error) {
    if (error.kind === 'key') return new ScrobbleError('LASTFM_KEY_INVALID', 'Last.fm refuses the API key of this server.', 409)
    if (error.kind === 'token') return new ScrobbleError('LASTFM_NOT_APPROVED', 'The access was not approved on Last.fm yet.', 409)
    return unreachable()
  }

  /** The page on which the user allows access; then call finishLastfm. */
  async function startLastfm(userId) {
    requireService('lastfm')
    let token
    try { ({ token } = await lastfm('auth.getToken')) } catch (error) { throw lastfmFailure(error) }
    if (!token) throw unreachable()
    pendingAuth.set(Number(userId), { token, at: now() })
    return { url: `${LASTFM_AUTH}?${new URLSearchParams({ api_key: keys().apiKey, token })}` }
  }

  async function finishLastfm(userId) {
    requireService('lastfm')
    const auth = pendingAuth.get(Number(userId))
    if (!auth || now() - auth.at > AUTH_TOKEN_MS) throw new ScrobbleError('LASTFM_NOT_APPROVED', 'Start again: the approval has expired.', 409)
    let session
    try { ({ session } = await lastfm('auth.getSession', { token: auth.token })) } catch (error) { throw lastfmFailure(error) }
    if (!session?.key || !session.name) throw unreachable()
    pendingAuth.delete(Number(userId))
    return save(userId, 'lastfm', String(session.name), String(session.key))
  }

  function disconnect(userId, service) {
    transaction(db, () => {
      q('DELETE FROM scrobble_accounts WHERE user_id = ? AND service = ?').run(Number(userId), String(service))
      q('DELETE FROM scrobble_queue WHERE user_id = ? AND service = ?').run(Number(userId), String(service))
    })
    return status(userId)
  }

  // ---- Last.fm API key of the server (admin) -------------------------------------

  const lastfmKey = () => ({ apiKey: keys().apiKey || '', hasSecret: Boolean(keys().secret) })

  async function setLastfmKey({ apiKey, secret } = {}) {
    const own = { apiKey: String(apiKey || '').trim(), secret: String(secret || '').trim() }
    if (!own.apiKey && !own.secret) { setSetting(db, 'lastfm', {}); return lastfmKey() }
    if (!/^[0-9a-f]{32}$/i.test(own.apiKey) || !/^[0-9a-f]{32}$/i.test(own.secret)) throw new ScrobbleError('LASTFM_KEY_INVALID', 'API key and shared secret have 32 characters each.')
    // A signed call tells whether both belong together.
    try { await lastfm('auth.getToken', {}, own) } catch (error) { throw lastfmFailure(error) }
    setSetting(db, 'lastfm', own)
    return lastfmKey()
  }

  async function stop() {
    stopped = true
    clearTimeout(timer)
    abort.abort()
    await running?.catch(() => {})
  }

  return { record, flush, kick, status, connectListenBrainz, startLastfm, finishLastfm, disconnect, lastfmKey, setLastfmKey, stop }
}
