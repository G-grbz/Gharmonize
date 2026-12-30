// Chromecast (Google Cast v2): JSON messages in small protobuf frames over
// TLS, played by Google's own "default media receiver" on the device.

import tls from 'node:tls'

const APP_ID = 'CC1AD845'
const NS = 'urn:x-cast:com.google.cast.'
const SENDER = 'sender-gharmonize'
const MAX_FRAME = 512 * 1024
const PLAYS = new Set(['audio/mpeg', 'audio/mp4', 'audio/flac', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/webm'])

function varint(n) {
  const out = []
  let value = n
  while (value > 127) { out.push((value % 128) | 128); value = Math.floor(value / 128) }
  out.push(value)
  return Buffer.from(out)
}

export function encodeFrame({ source = SENDER, destination, namespace, payload }) {
  const text = (field, value) => { const data = Buffer.from(value); return Buffer.concat([Buffer.from([(field << 3) | 2]), varint(data.length), data]) }
  const body = Buffer.concat([Buffer.from([0x08, 0]), text(2, source), text(3, destination), text(4, namespace), Buffer.from([0x28, 0]), text(6, JSON.stringify(payload))])
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

export function decodeFrame(body) {
  const fields = {}
  let at = 0
  const number = () => {
    let value = 0
    for (let shift = 1; ; shift *= 128) {
      if (at >= body.length || shift > 2 ** 35) throw new Error('bad frame')
      const byte = body[at++]
      value += (byte & 127) * shift
      if (byte < 128) return value
    }
  }
  while (at < body.length) {
    const tag = number()
    const wire = tag & 7
    if (wire === 0) fields[tag >> 3] = number()
    else if (wire === 2) {
      const length = number()
      if (at + length > body.length) throw new Error('bad frame')
      fields[tag >> 3] = body.subarray(at, at + length)
      at += length
    } else throw new Error('bad frame')
  }
  return { source: String(fields[2] || ''), destination: String(fields[3] || ''), namespace: String(fields[4] || ''), payload: fields[6] ? JSON.parse(String(fields[6])) : null }
}

// Cast devices have certificates of their own, which nothing can check; only
// songs the user chose to play there are told to them.
const connectTls = ({ address, port }) => tls.connect({ host: address, port, rejectUnauthorized: false })

export function createCastDriver(device, { connect = connectTls } = {}) {
  let socket = null
  let opening = null
  let heartbeat = null
  let lastHeard = 0
  let buffer = Buffer.alloc(0)
  let requestId = 0
  const waiting = new Map()
  let app = null
  let media = null
  let volume = null
  let ended = null
  let loadedUrl = null

  function fail(error) {
    clearInterval(heartbeat)
    const old = socket
    socket = null
    app = null
    media = null
    buffer = Buffer.alloc(0)
    old?.destroy()
    for (const { reject, timer } of waiting.values()) { clearTimeout(timer); reject(error) }
    waiting.clear()
  }

  function send(namespace, payload, destination = 'receiver-0') {
    if (!socket) throw new Error('not connected')
    socket.write(encodeFrame({ destination, namespace: NS + namespace, payload }))
  }

  function request(namespace, payload, destination, ms = 10_000) {
    const id = ++requestId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${payload.type}: no answer`)) }, ms)
      waiting.set(id, { resolve, reject, timer })
      try { send(namespace, { ...payload, requestId: id }, destination) } catch (error) { clearTimeout(timer); waiting.delete(id); reject(error) }
    })
  }

  function onMessage({ namespace, payload }) {
    lastHeard = Date.now()
    if (!payload) return
    if (payload.type === 'PING') return send('tp.heartbeat', { type: 'PONG' })
    if (payload.type === 'RECEIVER_STATUS') {
      if (Number.isFinite(payload.status?.volume?.level)) volume = payload.status.volume.level
      // Somebody else started another app on the device.
      if (app && !(payload.status?.applications || []).some((a) => a.sessionId === app.sessionId)) { app = null; media = null; ended = 'taken' }
    }
    if (namespace === `${NS}media` && payload.type === 'MEDIA_STATUS') {
      const status = payload.status?.[0]
      if (status) {
        media = { ...media, ...status, at: Date.now() }
        if (status.playerState === 'IDLE' && status.idleReason) ended = { FINISHED: 'finished', ERROR: 'error' }[status.idleReason] || ended || 'stopped'
      }
    }
    const waiter = waiting.get(payload.requestId)
    if (!waiter) return
    waiting.delete(payload.requestId)
    clearTimeout(waiter.timer)
    if (/^(LOAD_FAILED|LOAD_CANCELLED|LAUNCH_ERROR|INVALID_REQUEST|INVALID_PLAYER_STATE)$/.test(payload.type)) waiter.reject(Object.assign(new Error(payload.type), { refused: payload.type !== 'LAUNCH_ERROR' }))
    else waiter.resolve(payload)
  }

  function onData(chunk) {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0)
      if (length > MAX_FRAME) return fail(new Error('answer too large'))
      if (buffer.length < 4 + length) return
      const body = buffer.subarray(4, 4 + length)
      buffer = buffer.subarray(4 + length)
      try { onMessage(decodeFrame(body)) } catch {}
    }
  }

  function open() {
    if (socket) return Promise.resolve()
    opening ||= new Promise((resolve, reject) => {
      const s = connect(device)
      const timer = setTimeout(() => { s.destroy(); reject(new Error('no connection')) }, 8000)
      s.once(s.encrypted ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer)
        socket = s
        lastHeard = Date.now()
        send('tp.connection', { type: 'CONNECT' })
        heartbeat = setInterval(() => {
          if (Date.now() - lastHeard > 20_000) return fail(new Error('device does not answer'))
          try { send('tp.heartbeat', { type: 'PING' }) } catch {}
        }, 5000)
        heartbeat.unref?.()
        resolve()
      })
      s.on('data', onData)
      s.on('error', (error) => { clearTimeout(timer); reject(error); if (socket === s) fail(error) })
      s.on('close', () => { clearTimeout(timer); reject(new Error('closed')); if (socket === s) fail(new Error('closed')) })
    }).finally(() => { opening = null })
    return opening
  }

  async function launch() {
    await open()
    if (app) return
    const { status } = await request('receiver', { type: 'LAUNCH', appId: APP_ID }, undefined, 20_000)
    const started = status?.applications?.find((a) => a.appId === APP_ID)
    if (!started) throw new Error('the receiver did not start')
    app = { sessionId: started.sessionId, transportId: started.transportId }
    send('tp.connection', { type: 'CONNECT' }, app.transportId)
  }

  const control = async (payload) => {
    await open()
    if (!app || !media?.mediaSessionId) throw new Error('nothing is loaded')
    return request('media', { ...payload, mediaSessionId: media.mediaSessionId }, app.transportId)
  }

  return {
    supports: async (contentType) => PLAYS.has(contentType),

    async load(item) {
      await launch()
      media = null
      const answer = await request('media', {
        type: 'LOAD',
        sessionId: app.sessionId,
        autoplay: true,
        currentTime: item.startAt || 0,
        media: {
          contentId: item.url,
          contentType: item.contentType,
          streamType: 'BUFFERED',
          duration: item.duration || undefined,
          metadata: { metadataType: 3, title: item.title, artist: item.artist, albumName: item.album, ...(item.artUrl ? { images: [{ url: item.artUrl }] } : {}) }
        }
      }, app.transportId, 30_000)
      if (answer.type !== 'MEDIA_STATUS') throw new Error(answer.type)
      ended = null
      loadedUrl = item.url
    },
    play: () => control({ type: 'PLAY' }),
    pause: () => control({ type: 'PAUSE' }),
    seek: (seconds) => control({ type: 'SEEK', currentTime: seconds, resumeState: 'PLAYBACK_UNCHANGED' }),
    async stop() {
      if (socket && app) await request('receiver', { type: 'STOP', sessionId: app.sessionId }, undefined, 4000).catch(() => {})
      app = null
      media = null
    },
    async setVolume(level) {
      await open()
      volume = level
      await request('receiver', { type: 'SET_VOLUME', volume: { level } })
    },

    async status() {
      await open()
      if (app && media?.mediaSessionId && !ended) await request('media', { type: 'GET_STATUS', mediaSessionId: media.mediaSessionId }, app.transportId, 6000)
      if (volume === null) await request('receiver', { type: 'GET_STATUS' })
      const state = media?.playerState
      return {
        state: ended || !media ? 'idle' : state === 'PLAYING' ? 'playing' : state === 'PAUSED' ? 'paused' : state === 'IDLE' ? 'idle' : 'loading',
        ended,
        position: media ? (media.currentTime || 0) + (state === 'PLAYING' ? (Date.now() - media.at) / 1000 : 0) : null,
        url: loadedUrl,
        volume
      }
    },
    async close() {
      if (socket) { try { send('tp.connection', { type: 'CLOSE' }) } catch {} }
      fail(new Error('closed'))
    }
  }
}
