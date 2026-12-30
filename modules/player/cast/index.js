// Playing on a speaker or TV of the home network (DLNA, Chromecast). The
// server drives the device: it goes on to the next song, writes the play
// history, and hands out the songs under addresses that only work while the
// session lasts. Web and app are remote controls; closing them stops nothing.
// Off until an admin switches it on. Without a session nothing runs.

import crypto from 'node:crypto'
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import net from 'node:net'
import path from 'node:path'
import { contentTypeForFile } from '../stream.js'
import { findDevices, isHomeAddress } from './discovery.js'
import { createDlnaDriver, DLNA_FEATURES } from './dlna.js'
import { createCastDriver } from './chromecast.js'

export class CastError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'CastError'
    this.code = code
    this.status = status
  }
}

const MAX_QUEUE = 500
const MP3 = { format: 'mp3', bitrate: 320 }
const LOST_MS = 60_000
const START_MS = 30_000
// A search takes three seconds: its result is used again for a while.
const DEVICES_MS = 10 * 60_000
const DEVICES_REFRESH_MS = 60_000
const IDLE_END_MS = 30 * 60_000
const NEAR_END_S = 6

/** This machine's address on the way to `target`. */
function localAddressTo(target) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    const done = (value) => { try { socket.close() } catch {} resolve(value) }
    socket.on('error', () => done(null))
    // Only picks the route; no packet is sent.
    socket.connect(9, target, () => { try { done(socket.address().address) } catch { done(null) } })
  })
}

/** The address under which `device` can fetch songs from this server. */
export async function mediaBase({ device, req, directPort, docker, localTo = localAddressTo, lookup = dns.lookup }) {
  if (!docker && directPort) {
    const ip = await localTo(device.address)
    if (ip && ip !== '0.0.0.0') return `http://${ip}:${directPort}`
  }
  // In a container only the address that the browser used is known to work.
  const host = String(req?.get?.('host') || '')
  if (req?.playerVia === 'tunnel' || req?.protocol !== 'http' || !/^[a-z0-9.-]+(:\d+)?$/i.test(host)) return null
  const [name, port = '80'] = host.split(':')
  const ip = net.isIPv4(name) ? name : (await lookup(name, { family: 4 }).catch(() => null))?.address
  return ip && isHomeAddress(ip) ? `http://${ip}:${port}` : null
}

export function createCastService({
  getConfig, catalog, stream, artwork, onPlayed = () => {}, connectInfo = async () => ({}), logger = console,
  find = findDevices, drivers = { dlna: createDlnaDriver, cast: createCastDriver }, base = mediaBase, now = Date.now, pollMs = 1000,
  // A TV that is waking up can take long to answer. The same song is tried
  // for `giveUpMs`; the app gets its answer after `answerMs` ("loading").
  giveUpMs = 60_000, retryMs = 1000, answerMs = 8000,
  // So long after the start a position ahead of the clock is not believed.
  settleMs = 10_000
}) {
  const devices = new Map()
  const sessions = new Map()
  /** Why the last session of a user ended, for its remote control. */
  const endings = new Map()
  let searching = null
  let searchedAt = 0
  let searchedFor = ''
  let stopped = false

  const enabled = () => Boolean(getConfig().castEnabled)
  function requireOn() {
    if (!enabled()) throw new CastError('CAST_OFF', 'Playing on other devices is switched off on this server.', 409)
  }

  /** `replace`: devices that do not answer now are forgotten. */
  function search({ replace = true } = {}) {
    const addresses = getConfig().castAddresses || []
    searching ||= find({ addresses }).then((found) => {
      const used = [...sessions.values()].map((s) => s.device)
      if (replace) devices.clear()
      for (const device of [...used, ...found]) devices.set(device.id, device)
      searchedAt = now()
      searchedFor = addresses.join()
    }).finally(() => { searching = null })
    return searching
  }

  async function listDevices({ fresh = false } = {}) {
    requireOn()
    const age = now() - searchedAt
    if (fresh || !devices.size || age > DEVICES_MS || searchedFor !== (getConfig().castAddresses || []).join()) await search()
    else if (age > DEVICES_REFRESH_MS) search({ replace: false }).catch(() => {})
    return [...devices.values()].map(({ id, kind, name, model }) => ({ id, kind, name, model }))
  }

  // ---- session --------------------------------------------------------------------

  function snapshot(session, { tracks = false } = {}) {
    if (!session) return { active: false }
    const running = session.state === 'playing' && session.positionAt
    const position = session.position + (running ? (now() - session.positionAt) / 1000 : 0)
    return {
      active: true,
      device: { id: session.device.id, name: session.device.name, kind: session.device.kind },
      state: session.state,
      trackIds: session.queue,
      index: session.index,
      position: Math.max(0, session.duration ? Math.min(position, session.duration) : position),
      duration: session.duration,
      volume: session.volume,
      repeat: session.repeat,
      ...(tracks ? { tracks: catalog.getTracksByIds(session.queue, session.userId) } : {})
    }
  }

  const cleanIds = (value) => (Array.isArray(value) ? value : []).map(Number).filter((id) => Number.isInteger(id) && id > 0).slice(0, MAX_QUEUE)
  const cleanRepeat = (value) => (['one', 'all'].includes(value) ? value : 'off')

  const current = (userId, options) => {
    const session = sessions.get(Number(userId))
    return session ? snapshot(session, options) : { active: false, reason: endings.get(Number(userId)) }
  }

  /** Waits for `job`, but not longer than an app waits for its answer. */
  async function soon(job) {
    let timer
    job.catch(() => {})
    try { await Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, answerMs) })]) } finally { clearTimeout(timer) }
  }

  // Commands of one session run one after the other.
  function run(session, job) {
    const result = session.chain.then(() => {
      if (session.closed) throw new CastError('CAST_ENDED', 'Playing on this device has ended.', 409)
      return job()
    })
    session.chain = result.catch(() => {})
    return result
  }

  function report(session, completed) {
    const id = session.playingId
    const played = Math.round(session.played)
    session.playingId = null
    session.played = 0
    if (id && (completed || played >= 1000)) try { onPlayed(session.userId, { trackId: id, playedMs: played, completed }) } catch {}
  }

  async function mediaFor(session, track, plain) {
    const file = path.basename(track.rel_path || '')
    const type = contentTypeForFile(file)
    // An .m4a with lossless sound (ALAC) plays on hardly any device.
    const direct = !plain && !(track.lossless && type === 'audio/mp4') && await session.driver.supports(type)
    session.direct = direct && type !== 'audio/mpeg'
    const ext = direct ? path.extname(file).toLowerCase() : '.mp3'
    const info = catalog.getTracksByIds([track.id], session.userId)[0] || {}
    session.formats.set(track.id, direct)
    return {
      url: `${session.base}/api/player/cast/media/${session.token}/${track.id}${ext}`,
      contentType: direct ? type : 'audio/mpeg',
      title: info.title || track.title || file,
      artist: info.artist || track.artist_name || '',
      album: info.album || track.album_title || '',
      artUrl: `${session.base}/api/player/cast/art/${session.token}/${track.id}.jpg`,
      duration: Number(track.duration) || 0
    }
  }

  async function load(session, index, { startAt = 0, plain = false } = {}) {
    if (session.closed) return
    report(session, false)
    const track = catalog.getTrackRow(session.queue[index], session.userId)
    Object.assign(session, { index, state: 'loading', position: startAt, positionAt: 0, duration: Number(track?.duration) || 0, heard: false, reload: false })
    if (!track) return skipBroken(session)
    session.interrupted = false
    for (const since = now(); ;) {
      try {
        const media = await mediaFor(session, track, plain)
        if (!session.formats.get(track.id)) await stream.prepare(track, MP3).catch((error) => { throw Object.assign(error, { refused: true }) })
        if (session.closed) return
        await session.driver.load({ ...media, startAt })
        break
      } catch (error) {
        if (session.closed) return
        logger.warn?.(`⚠️ [player] ${session.device.name}: ${error.message}`)
        if (error.refused) return broken(session)
        // No answer says nothing about the song: never skip it for that.
        if (now() - since >= giveUpMs) return end(session, 'lost', { leave: true })
        await new Promise((resolve) => setTimeout(resolve, retryMs))
        if (session.interrupted) return Object.assign(session, { state: 'paused', positionAt: 0, reload: true })
      }
    }
    // Ended while the device was still loading: silence it again.
    if (session.closed) return session.driver.stop().catch(() => {})
    Object.assign(session, { playingId: track.id, played: 0, loadedAt: now(), from: { position: startAt, at: now() }, seenAt: now(), idleSince: 0, polledAt: now() })
    // The next song is converted ahead, so there is no gap before it.
    const next = catalog.getTrackRow(session.queue[index + 1], session.userId)
    if (next && !await session.driver.supports(contentTypeForFile(next.rel_path)).catch(() => true)) stream.prepare(next, MP3).catch(() => {})
  }

  // The device refused the song: once more as MP3, then on to the next one.
  function broken(session) {
    if (session.direct) return load(session, session.index, { startAt: session.position, plain: true })
    return skipBroken(session)
  }

  async function skipBroken(session) {
    session.errors += 1
    if (session.errors >= 3 || session.index + 1 >= session.queue.length) return end(session, 'failed')
    return load(session, session.index + 1)
  }

  async function finished(session) {
    session.errors = 0
    report(session, true)
    if (session.repeat === 'one') return load(session, session.index)
    if (session.index + 1 < session.queue.length) return load(session, session.index + 1)
    if (session.repeat === 'all') return load(session, 0)
    Object.assign(session, { state: 'paused', position: 0, positionAt: 0, reload: true })
  }

  async function observe(session) {
    const status = await session.driver.status()
    const time = now()
    session.seenAt = time
    if (status.volume !== null && status.volume !== undefined) session.volume = status.volume
    if (session.reload) return
    if (status.ended === 'taken' || (status.url && session.heard && !status.url.includes(session.token))) return end(session, 'taken', { leave: true })
    // Some devices first report a wrong place: that must not look like the end.
    const most = session.from ? session.from.position + (time - session.from.at) / 1000 : Infinity
    if (time - session.loadedAt < settleMs && status.position > most + 5) status.position = most
    if (status.state === 'idle') {
      const near = !session.duration || session.position + (session.positionAt ? (time - session.positionAt) / 1000 : 0) >= session.duration - NEAR_END_S
      if (status.ended === 'finished' || (!status.ended && session.heard && near)) return finished(session)
      if (status.ended === 'error') return broken(session)
      // Shorter than the time between two looks at the device.
      if (!session.heard && !status.ended && session.duration && time - session.loadedAt > (session.duration - session.position + 3) * 1000) return finished(session)
      if (!session.heard && !status.ended) {
        if (time - session.loadedAt <= START_MS) return
        // Accepted but silent: as MP3, then once more, then it is the device.
        if (session.direct) return broken(session)
        session.silent += 1
        return session.silent > 1 ? end(session, 'lost') : load(session, session.index, { startAt: session.position })
      }
      // Stopped with the device's own remote: "play" continues from here.
      Object.assign(session, { state: 'paused', positionAt: 0, reload: true })
      return
    }
    if (status.state === 'playing') {
      if (session.state === 'playing') session.played += Math.min(time - session.polledAt, 5000)
      session.heard = true
      session.silent = 0
    }
    session.polledAt = time
    session.state = status.state
    if (status.position !== null) { session.position = status.position; session.positionAt = status.state === 'playing' ? time : 0 }
  }

  function schedule(session, ms = pollMs) {
    if (session.closed) return
    session.timer = setTimeout(() => {
      run(session, async () => {
        try { await observe(session) } catch {
          if (now() - session.seenAt > LOST_MS) await end(session, 'lost', { leave: true })
        }
        if (session.closed) return
        if (session.state === 'playing' || session.state === 'loading') session.idleSince = 0
        else session.idleSince ||= now()
        if (session.idleSince && now() - session.idleSince > IDLE_END_MS) await end(session, 'idle')
      }).catch(() => {}).finally(() => schedule(session, session.state === 'paused' ? pollMs * 3 : pollMs))
    }, ms)
    session.timer.unref?.()
  }

  async function end(session, reason, { leave = false } = {}) {
    if (session.closed) return
    session.closed = true
    clearTimeout(session.timer)
    report(session, false)
    if (sessions.get(session.userId) === session) sessions.delete(session.userId)
    endings.set(session.userId, reason)
    // It may have a new address: search again when it is asked for.
    if (reason === 'lost' || reason === 'failed') searchedAt = 0
    if (!leave) await session.driver.stop().catch(() => {})
    await session.driver.close().catch(() => {})
  }

  const own = (userId) => {
    const session = sessions.get(Number(userId))
    if (!session) throw new CastError('CAST_ENDED', 'Playing on this device has ended.', 409)
    return session
  }

  // ---- commands --------------------------------------------------------------------

  async function start(req, userId, { deviceId, trackIds, index = 0, position = 0, repeat = 'off' } = {}) {
    requireOn()
    // Nobody shall start the speakers at home from the internet by mistake.
    if (!['loopback', 'lan', 'tailscale'].includes(req.playerNetwork)) throw new CastError('CAST_HOME_ONLY', 'Only possible in the home network.', 403)
    const known = () => devices.get(String(deviceId))
    if (!known()) await search()
    const device = known()
    if (!device) throw new CastError('CAST_DEVICE_GONE', 'The device was not found. Search again.', 404)
    const queue = cleanIds(trackIds)
    if (!queue.length) throw new CastError('CAST_EMPTY', 'There is no song of your library in the queue.')
    // An app that lost the answer asks again: that is no second start.
    const request = JSON.stringify([device.id, queue, index])
    const running = sessions.get(Number(userId))
    if (running?.request === request && now() - running.startedAt < 2 * 60_000) return snapshot(running)
    const info = await connectInfo(req)
    const url = await base({ device, req, directPort: info.directPort, docker: info.docker })
    if (!url) throw new CastError('CAST_NO_ADDRESS', 'Devices cannot reach this server: switch on access from the home network.', 409)
    for (const other of [...sessions.values()]) if (other.userId === Number(userId) || other.device.id === device.id) await end(other, 'replaced')
    const session = {
      request, startedAt: now(), silent: 0, interrupted: false,
      userId: Number(userId), device, driver: drivers[device.kind](device), base: url, token: crypto.randomBytes(24).toString('base64url'),
      queue, index: 0, repeat: cleanRepeat(repeat), state: 'loading', position: 0, positionAt: 0, duration: 0, volume: null,
      formats: new Map(), errors: 0, played: 0, playingId: null, chain: Promise.resolve(), closed: false, timer: null, seenAt: now(), polledAt: now(), idleSince: 0
    }
    sessions.set(session.userId, session)
    const at = Math.min(Math.max(0, Math.floor(Number(index)) || 0), queue.length - 1)
    await soon(run(session, () => load(session, at, { startAt: Math.max(0, Number(position) || 0) })).finally(() => schedule(session)))
    if (session.closed) throw endings.get(session.userId) === 'lost' ? new CastError('CAST_LOST', 'The device does not answer.', 502) : new CastError('CAST_FAILED', 'The device could not play the song.', 502)
    return snapshot(session)
  }

  const guard = async (session, job) => {
    try { await soon(run(session, job)) } catch (error) {
      if (error instanceof CastError) throw error
      throw new CastError('CAST_FAILED', `The device did not follow: ${error.message}`, 502)
    }
    return current(session.userId)
  }

  /** { action, ... }: play, pause, seek, volume, jump, queue, repeat. */
  function command(userId, { action, ...value } = {}) {
    const session = own(userId)
    const driver = session.driver
    // These need not wait until the device has answered for another song.
    if (action === 'pause' || action === 'jump' || (action === 'queue' && value.restart)) session.interrupted = true
    switch (action) {
      case 'play': return guard(session, async () => {
        if (session.reload) return load(session, session.index, { startAt: session.position })
        await driver.play()
        Object.assign(session, { state: 'playing', positionAt: now(), polledAt: now() })
      })
      case 'pause': return guard(session, async () => {
        if (session.reload) return
        await driver.pause()
        const { position } = snapshot(session)
        Object.assign(session, { state: 'paused', position, positionAt: 0 })
      })
      case 'seek': return guard(session, async () => {
        const position = Math.max(0, Math.min(Number(value.position) || 0, session.duration || Infinity))
        if (!session.reload) await driver.seek(position)
        Object.assign(session, { position, positionAt: session.state === 'playing' ? now() : 0, from: { position, at: now() } })
      })
      case 'volume': return guard(session, async () => {
        const level = Math.max(0, Math.min(1, Number(value.volume) || 0))
        await driver.setVolume(level)
        session.volume = level
      })
      case 'jump': return guard(session, async () => {
        const index = Number(value.index)
        if (!Number.isInteger(index) || !session.queue[index]) throw new CastError('CAST_EMPTY', 'There is no such song in the queue.')
        session.errors = 0
        await load(session, index)
      })
      // A changed queue; the current song plays on if it is still the same.
      case 'queue': return guard(session, async () => {
        const queue = cleanIds(value.trackIds)
        const index = Number(value.index)
        if (!Number.isInteger(index) || !queue[index]) throw new CastError('CAST_EMPTY', 'There is no such song in the queue.')
        const same = !value.restart && queue[index] === session.queue[session.index]
        Object.assign(session, { queue, index, errors: 0 })
        if (!same) await load(session, index)
      })
      case 'repeat': return guard(session, async () => { session.repeat = cleanRepeat(value.repeat) })
      default: throw new CastError('CAST_COMMAND', 'Unknown command.')
    }
  }

  async function finish(userId) {
    const session = sessions.get(Number(userId))
    if (!session) return { active: false }
    const last = snapshot(session)
    // Right away, also while the device is still loading.
    await end(session, 'user')
    return { ...last, active: false }
  }

  // ---- what the device fetches ----------------------------------------------------------

  function byToken(token, id) {
    for (const session of sessions.values()) {
      const a = Buffer.from(session.token)
      const b = Buffer.from(String(token))
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return session.queue.includes(id) ? session : null
    }
    return null
  }

  // Players in these devices are web pages of another origin.
  function openHeaders(res) {
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' })
  }

  async function serveMedia(req, res) {
    const id = Number.parseInt(req.params.file, 10)
    const session = byToken(req.params.token, id)
    const track = session && catalog.getTrackRow(id, session.userId)
    if (!track) return res.status(404).end()
    openHeaders(res)
    res.set({ 'transferMode.dlna.org': 'Streaming', 'contentFeatures.dlna.org': DLNA_FEATURES })
    if (session.formats.get(id)) return stream.serveTrack(req, res, track, { quality: 'original' })
    // Many devices need the length: send the finished file.
    try { await stream.prepare(track, MP3) } catch { return res.status(500).end() }
    return stream.serveTrack(req, res, track, MP3)
  }

  async function serveArt(req, res) {
    const id = Number.parseInt(req.params.file, 10)
    const session = byToken(req.params.token, id)
    const art = session && await artwork.getArtwork('track', id, 600, session.userId)
    if (!art) return res.status(404).end()
    openHeaders(res)
    res.type(art.contentType)
    res.sendFile(art.file, { dotfiles: 'allow' }, (error) => { if (error && !res.headersSent) res.status(404).end() })
  }

  async function endAll() {
    await Promise.all([...sessions.values()].map((session) => end(session, 'off')))
    devices.clear()
  }

  return {
    listDevices, start, command, finish, serveMedia, serveArt,
    session: (userId, options) => (enabled() ? current(userId, options) : { active: false }),
    /** After a settings change. */
    apply: () => { if (!enabled() && (sessions.size || devices.size)) endAll().catch(() => {}) },
    async stop() { if (!stopped) { stopped = true; await endAll() } }
  }
}
