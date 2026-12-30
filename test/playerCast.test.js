import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import express from 'express'
import { writeTrack, age, tmpDir, silentLogger } from './fixtures/playerAudio.mjs'
import { startPlayerService } from '../modules/player/service.js'
import { mediaBase } from '../modules/player/cast/index.js'
import { parseRenderer, describeRenderer, parseCastAnswer, castDevice, mdnsQuery, isHomeAddress, unescapeXml, xmlText } from '../modules/player/cast/discovery.js'
import { clockTime, parseClockTime, didl } from '../modules/player/cast/dlna.js'
import { createCastDriver, encodeFrame, decodeFrame } from '../modules/player/cast/chromecast.js'

const DESCRIPTION = (control = '/ctl/') => `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device>
  <friendlyName>Salon &amp; Mutfak</friendlyName><modelName>Fake 1</modelName><UDN>uuid:fake</UDN><serviceList>
  ${['AVTransport', 'RenderingControl', 'ConnectionManager'].map((s) => `<service><serviceType>urn:schemas-upnp-org:service:${s}:1</serviceType><controlURL>${control}${s}</controlURL></service>`).join('')}
  </serviceList></device></root>`

const WITH_FLAC = ['mp3', 'flac', 'mp3']
const ffmpeg = { skip: spawnSync('ffmpeg', ['-version']).status === 0 ? false : 'ffmpeg not available' }

const until = async (check, what) => {
  for (let i = 0; i < 400; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)) }
  assert.fail(`timed out: ${what}`)
}

// A renderer that really fetches its songs. `formats`: what it says it plays.
async function fakeRenderer(t, { formats = 'http-get:*:audio/mpeg:*', refuse = null } = {}) {
  const state = { calls: [], fetched: [], transport: 'STOPPED', url: '', meta: '', position: 0, volume: 30, down: false, missed: 0 }
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(DESCRIPTION())
    if (state.down) { state.missed += 1; return req.socket.destroy() }
    let body = ''
    for await (const chunk of req) body += chunk
    const action = /#(\w+)"/.exec(req.headers.soapaction)[1]
    state.calls.push(action)
    const answer = (fields = {}) => res.end(`<s:Envelope><s:Body><u:${action}Response>${Object.entries(fields).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</u:${action}Response></s:Body></s:Envelope>`)
    const error = (code) => { res.statusCode = 500; res.end(`<s:Fault><errorCode>${code}</errorCode><errorDescription>no</errorDescription></s:Fault>`) }
    switch (action) {
      case 'GetProtocolInfo': return answer({ Source: '', Sink: formats })
      case 'SetAVTransportURI': {
        state.url = xmlText(body, 'CurrentURI')
        state.meta = unescapeXml(/<CurrentURIMetaData>([\s\S]*?)<\/CurrentURIMetaData>/.exec(body)[1])
        if (refuse?.(state.url)) return error(714)
        const song = await fetch(state.url)
        state.fetched.push({ url: state.url, status: song.status, type: song.headers.get('content-type'), length: Number(song.headers.get('content-length')), bytes: (await song.arrayBuffer()).byteLength, headers: song.headers })
        state.transport = 'STOPPED'
        state.position = 0
        return answer()
      }
      case 'Play': state.transport = 'PLAYING'; return answer()
      case 'Pause': state.transport = 'PAUSED_PLAYBACK'; return answer()
      case 'Stop': state.transport = 'STOPPED'; return answer()
      case 'Seek': state.position = parseClockTime(xmlText(body, 'Target')); return answer()
      case 'SetVolume': state.volume = Number(xmlText(body, 'DesiredVolume')); return answer()
      case 'GetVolume': return answer({ CurrentVolume: state.volume })
      case 'GetTransportInfo': return answer({ CurrentTransportState: state.transport })
      case 'GetPositionInfo': return answer({ RelTime: clockTime(state.position), TrackURI: state.url })
      default: return error(401)
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${server.address().port}/desc.xml`
  state.device = parseRenderer(DESCRIPTION(), url, () => true)
  return state
}

async function start(t, devices, castOptions = {}, formats = ['mp3', 'mp3', 'mp3']) {
  const root = tmpDir('ghp-cast-')
  const library = path.join(root, 'outputs')
  for (const [i, ext] of formats.entries()) {
    const file = path.join(library, 'Barış Manço', `${i + 1}.${ext}`)
    await writeTrack(file, { title: `Şarkı ${i + 1}`, artist: 'Barış Manço', album: 'Mançoloji', trackNumber: String(i + 1) })
    age(file)
  }
  const app = express()
  app.use(express.json())
  const server = await new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve(s)) })
  const origin = `http://127.0.0.1:${server.address().port}`
  const service = await startPlayerService({
    env: {}, logger: silentLogger, dataDir: path.join(root, 'data'), cacheDir: path.join(root, 'cache'), defaultLibraryDir: library,
    initialScanDelayMs: -1, backupDelayMs: -1, appUpdateOptions: { enabled: false }, tailscaleProbe: { get: async () => ({}) },
    castOptions: { find: async () => devices, base: async () => origin, pollMs: 25, settleMs: 0, ...castOptions }
  })
  app.use('/api/player', service.router)
  t.after(async () => { server.closeAllConnections(); server.close(); await service.stop(); fs.rmSync(root, { recursive: true, force: true }) })
  service.context.auth.createUser({ username: 'admin', password: 'supersecret', role: 'admin' })
  await service.context.scanner.requestScan('all')
  const login = await (await fetch(`${origin}/api/player/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'supersecret', client: 'device' }) })).json()
  const call = async (method, url, body) => {
    const res = await fetch(`${origin}/api/player${url}`, { method, headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  const { db } = service.context
  const ids = db.prepare('SELECT id FROM tracks ORDER BY title').all().map((r) => r.id)
  // The test songs last a second; the device decides when one ends.
  db.prepare('UPDATE tracks SET duration = 200').run()
  return { service, call, ids, db, origin }
}

test('descriptions and answers of devices are not trusted', async () => {
  const xml = DESCRIPTION()
  const device = parseRenderer(xml, 'http://192.168.1.20:80/desc.xml')
  assert.equal(device.name, 'Salon & Mutfak')
  assert.equal(device.services.AVTransport.url, 'http://192.168.1.20/ctl/AVTransport')
  assert.equal(parseRenderer(DESCRIPTION('http://192.168.1.1/admin/'), 'http://192.168.1.20/desc.xml'), null, 'another machine')
  assert.equal(parseRenderer(DESCRIPTION('http://example.com/'), 'http://192.168.1.20/desc.xml'), null)
  const never = () => assert.fail('must not be fetched')
  assert.equal(await describeRenderer('http://127.0.0.1/x', '127.0.0.1', { fetchImpl: never }), null)
  assert.equal(await describeRenderer('http://192.168.1.5/x', '192.168.1.20', { fetchImpl: never }), null)
  assert.equal(await describeRenderer('file:///etc/passwd', '192.168.1.20', { fetchImpl: never }), null)
  assert.deepEqual(['192.168.1.2', '10.0.0.1', '127.0.0.1', '8.8.8.8', '100.64.0.1', 'nas'].map(isHomeAddress), [true, true, false, false, false, false])
  assert.ok(didl({ title: '<A> & "B"', artist: '', album: '', contentType: 'audio/mpeg', url: 'http://x/?a=1&b=2', duration: 61 }).includes('&lt;A&gt; &amp; &quot;B&quot;'))
  assert.deepEqual([clockTime(3725.9), parseClockTime('1:02:05.500'), parseClockTime('NOT_IMPLEMENTED')], ['01:02:05', 3725.5, null])
})

test('mDNS answers of Chromecast devices are read; broken ones do not hang', () => {
  const name = (text) => Buffer.concat([...text.split('.').map((p) => Buffer.concat([Buffer.from([Buffer.byteLength(p)]), Buffer.from(p)])), Buffer.from([0])])
  const record = (type, data) => { const head = Buffer.alloc(10); head.writeUInt16BE(type, 0); head.writeUInt16BE(1, 2); head.writeUInt16BE(data.length, 8); return Buffer.concat([name('Oda-123._googlecast._tcp.local'), head, data]) }
  const txt = ['id=abc', 'fn=Oturma Odası', 'md=Nest Mini', 'ca=4'].map((s) => Buffer.concat([Buffer.from([Buffer.byteLength(s)]), Buffer.from(s)]))
  const head = Buffer.alloc(12)
  head.writeUInt16BE(2, 6)
  const packet = Buffer.concat([head, record(33, Buffer.concat([Buffer.from([0, 0, 0, 0, 0x1f, 0x49]), name('x.local')])), record(16, Buffer.concat(txt))])
  const [answer] = parseCastAnswer(packet)
  assert.equal(answer.port, 8009)
  assert.equal(castDevice('192.168.1.9', answer).name, 'Oturma Odası')
  assert.equal(castDevice('192.168.1.9', { port: 1, txt: { ca: '1' } }), null, 'no sound')
  const loop = Buffer.concat([head, Buffer.from([0xc0, 12])])
  assert.throws(() => parseCastAnswer(loop))
  for (let i = 12; i < packet.length; i += 7) { try { parseCastAnswer(packet.subarray(0, i)) } catch (e) { assert.ok(e instanceof Error) } }
  assert.equal(mdnsQuery('_googlecast._tcp.local').length, 12 + 24 + 4)
})

test('the address for the device: own network address, or the one of the browser in Docker', async () => {
  const device = { address: '192.168.1.20' }
  const req = (host, extra = {}) => ({ protocol: 'http', get: () => host, ...extra })
  const lookup = async (name) => ({ address: name === 'nas' ? '192.168.1.3' : '93.184.216.34' })
  assert.equal(await mediaBase({ device, directPort: 5174, localTo: async () => '192.168.1.3' }), 'http://192.168.1.3:5174')
  const docker = (r) => mediaBase({ device, directPort: 5174, docker: true, req: r, lookup, localTo: () => assert.fail() })
  assert.equal(await docker(req('192.168.1.3:5174')), 'http://192.168.1.3:5174')
  assert.equal(await docker(req('nas:5174')), 'http://192.168.1.3:5174')
  assert.equal(await docker(req('example.com')), null)
  assert.equal(await docker(req('localhost:5174')), null)
  assert.equal(await docker(req('192.168.1.3', { playerVia: 'tunnel' })), null)
})

test('off by default: no search, no session, no media', async (t) => {
  const { call } = await start(t, [])
  for (const [method, url, body] of [['GET', '/cast/devices'], ['POST', '/cast/session', { deviceId: 'x', trackIds: [1] }]]) {
    const res = await call(method, url, body)
    assert.deepEqual([res.status, res.body.error.code], [409, 'CAST_OFF'])
  }
  assert.deepEqual((await call('GET', '/cast/session')).body, { active: false })
  assert.equal((await call('GET', '/status')).body.cast, false)
})

test('DLNA: plays the queue, converts what the device cannot play, writes the history', ffmpeg, async (t) => {
  const renderer = await fakeRenderer(t)
  const { call, ids, origin, db } = await start(t, [renderer.device], {}, WITH_FLAC)
  await call('PATCH', '/admin/config', { castEnabled: true })
  assert.deepEqual((await call('GET', '/cast/devices')).body.items.map((d) => [d.name, d.kind]), [['Salon & Mutfak', 'dlna']])
  assert.equal((await call('POST', '/cast/session', { deviceId: 'yok', trackIds: ids })).status, 404)
  const begun = await call('POST', '/cast/session', { deviceId: renderer.device.id, trackIds: ids, index: 0, position: 30 })
  assert.equal(begun.status, 200)
  assert.equal(renderer.position, 30)
  assert.match(renderer.meta, /<dc:title>Şarkı 1<\/dc:title>/)
  const [first] = renderer.fetched
  assert.deepEqual([first.status, first.type, first.length === first.bytes], [200, 'audio/mpeg', true])
  assert.equal(first.headers.get('cross-origin-resource-policy'), 'cross-origin')
  await until(async () => (await call('GET', '/cast/session')).body.state === 'playing', 'playing')

  assert.equal((await call('PATCH', '/cast/session', { action: 'pause' })).body.state, 'paused')
  assert.equal(renderer.transport, 'PAUSED_PLAYBACK')
  await call('PATCH', '/cast/session', { action: 'play' })
  await call('PATCH', '/cast/session', { action: 'volume', volume: 0.5 })
  assert.equal(renderer.volume, 50)
  assert.equal((await call('PATCH', '/cast/session', { action: 'seek', position: 100 })).body.duration, 200)
  assert.equal(renderer.position, 100)

  // The song ends by itself: the next one, a FLAC, arrives as a whole MP3.
  renderer.position = 199
  await until(async () => (await call('GET', '/cast/session')).body.position >= 199, 'position')
  renderer.transport = 'STOPPED'
  await until(() => renderer.fetched.length === 2, 'second song')
  assert.deepEqual([renderer.fetched[1].type, renderer.fetched[1].length === renderer.fetched[1].bytes, /\.mp3$/.test(renderer.fetched[1].url)], ['audio/mpeg', true, true])
  await until(async () => { const s = (await call('GET', '/cast/session')).body; return s.index === 1 && s.state === 'playing' }, 'second plays')
  assert.deepEqual({ ...db.prepare('SELECT track_id, completed, context FROM play_history').get() }, { track_id: ids[0], completed: 1, context: 'cast' })

  // Stopped with the remote of the TV: waits, and goes on from there.
  renderer.position = 50
  await until(async () => { const { position } = (await call('GET', '/cast/session')).body; return position >= 50 && position < 60 }, 'position 50')
  renderer.transport = 'STOPPED'
  await until(async () => (await call('GET', '/cast/session')).body.state === 'paused', 'paused by the device')
  await call('PATCH', '/cast/session', { action: 'play' })
  assert.equal(renderer.fetched.length, 3)
  assert.ok(renderer.position >= 50)

  // A new queue keeps the current song; the address dies with the session.
  await call('PATCH', '/cast/session', { action: 'queue', trackIds: [ids[2], ids[1]], index: 1 })
  assert.equal(renderer.fetched.length, 3)
  const withTracks = (await call('GET', '/cast/session?tracks=1')).body
  assert.deepEqual([withTracks.index, withTracks.tracks.map((x) => x.title)], [1, ['Şarkı 3', 'Şarkı 2']])
  const { url } = renderer.fetched[2]
  assert.equal((await fetch(url.replace(/\/\d+\.mp3$/, `/${ids[0]}.mp3`))).status, 404, 'not in the queue')
  assert.equal((await fetch(url, { headers: { range: 'bytes=0-9' } })).status, 206)
  await call('DELETE', '/cast/session')
  assert.equal(renderer.transport, 'STOPPED')
  assert.equal((await fetch(url)).status, 404)
  assert.equal((await fetch(`${origin}/api/player/cast/media/x/${ids[0]}.mp3`)).status, 404)
  assert.equal((await call('PATCH', '/cast/session', { action: 'play' })).status, 409)
})

test('a refused format is sent again as MP3; another sender takes the device over', ffmpeg, async (t) => {
  const renderer = await fakeRenderer(t, { formats: 'http-get:*:audio/mpeg:*,http-get:*:audio/x-flac:*', refuse: (url) => url.endsWith('.flac') })
  const { call, ids } = await start(t, [renderer.device], {}, WITH_FLAC)
  await call('PATCH', '/admin/config', { castEnabled: true })
  await call('GET', '/cast/devices')
  const begun = await call('POST', '/cast/session', { deviceId: renderer.device.id, trackIds: ids, index: 1 })
  assert.equal(begun.body.index, 1)
  assert.match(renderer.url, /\.mp3$/)
  await until(async () => (await call('GET', '/cast/session')).body.state === 'playing', 'playing')
  renderer.url = 'http://192.168.1.50/other.mp3'
  await until(async () => !(await call('GET', '/cast/session')).body.active, 'taken over')
  assert.equal(renderer.transport, 'PLAYING', 'the other sender is not stopped')

  await call('POST', '/cast/session', { deviceId: renderer.device.id, trackIds: ids })
  await call('PATCH', '/admin/config', { castEnabled: false })
  await until(() => renderer.transport === 'STOPPED', 'switched off')
})

test('a device that is slow to answer: the same song waits for it, none is skipped', async (t) => {
  const renderer = await fakeRenderer(t)
  const { call, ids } = await start(t, [renderer.device], { answerMs: 100, retryMs: 20, giveUpMs: 1500 })
  await call('PATCH', '/admin/config', { castEnabled: true })
  await call('GET', '/cast/devices')
  renderer.down = true
  const wish = { deviceId: renderer.device.id, trackIds: ids, index: 0, position: 12 }
  const begun = (await call('POST', '/cast/session', wish)).body
  assert.deepEqual([begun.active, begun.state, begun.index], [true, 'loading', 0])
  await until(() => renderer.missed > 5, 'tried again')
  // The phone lost the answer and asks once more: not a second start.
  assert.equal((await call('POST', '/cast/session', wish)).body.index, 0)
  renderer.down = false
  await until(async () => (await call('GET', '/cast/session')).body.state === 'playing', 'playing')
  assert.equal((await call('GET', '/cast/session')).body.index, 0)
  assert.equal(renderer.position, 12)
  assert.equal((await call('POST', '/cast/session', wish)).body.state, 'playing')
  assert.equal(renderer.fetched.length, 1)

  // A song chosen while the device hangs is the one that plays.
  renderer.down = true
  await call('PATCH', '/cast/session', { action: 'jump', index: 1 })
  await call('PATCH', '/cast/session', { action: 'jump', index: 2 })
  renderer.down = false
  await until(async () => { const s = (await call('GET', '/cast/session')).body; return s.index === 2 && s.state === 'playing' }, 'the chosen song')

  // It never answers: the session ends and says why; the queue stayed put.
  renderer.down = true
  assert.equal((await call('PATCH', '/cast/session', { action: 'jump', index: 1 })).body.index, 1)
  await until(async () => !(await call('GET', '/cast/session')).body.active, 'given up')
  assert.deepEqual((await call('GET', '/cast/session')).body, { active: false, reason: 'lost' })
})

test('a wrong position right after the start does not end the song', async (t) => {
  const renderer = await fakeRenderer(t)
  const { call, ids, db } = await start(t, [renderer.device], { settleMs: 60_000 })
  await call('PATCH', '/admin/config', { castEnabled: true })
  await call('GET', '/cast/devices')
  await call('POST', '/cast/session', { deviceId: renderer.device.id, trackIds: ids })
  renderer.position = 199
  await until(async () => (await call('GET', '/cast/session')).body.state === 'playing', 'playing')
  assert.ok((await call('GET', '/cast/session')).body.position < 20)
  renderer.transport = 'STOPPED'
  await until(async () => (await call('GET', '/cast/session')).body.state === 'paused', 'waits')
  assert.deepEqual([(await call('GET', '/cast/session')).body.index, renderer.fetched.length], [0, 1])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM play_history WHERE completed = 1').get().n, 0)
  // Sent there or moved close to the end by the user, it does end.
  await call('PATCH', '/cast/session', { action: 'play' })
  await call('PATCH', '/cast/session', { action: 'seek', position: 199 })
  await until(async () => { const s = (await call('GET', '/cast/session')).body; return s.state === 'playing' && s.position >= 199 }, 'near the end')
  renderer.transport = 'STOPPED'
  await until(async () => (await call('GET', '/cast/session')).body.index === 1, 'next song')
})

test('found devices are remembered for some minutes', async (t) => {
  let searches = 0
  let time = Date.now()
  const devices = []
  const { call } = await start(t, [], { now: () => time, find: async () => { searches += 1; return [...devices] } })
  await call('PATCH', '/admin/config', { castEnabled: true })
  const names = async (query = '') => (await call('GET', `/cast/devices${query}`)).body.items.map((d) => d.name)
  assert.deepEqual([await names(), await names(), searches], [[], [], 2], 'nothing found is not remembered')
  devices.push({ id: 'a', name: 'TV', kind: 'dlna', model: '' })
  assert.deepEqual([await names(), await names(), searches], [['TV'], ['TV'], 3])
  assert.deepEqual([await names('?fresh=1'), searches], [['TV'], 4])
  // Older than a minute: answered at once, renewed behind it.
  time += 2 * 60_000
  devices.splice(0, 1, { id: 'b', name: 'Hoparlör', kind: 'cast', model: '' })
  assert.deepEqual([await names(), searches], [['TV'], 5])
  assert.deepEqual([await names(), searches], [['TV', 'Hoparlör'], 5])
  time += 11 * 60_000
  assert.deepEqual([await names(), searches], [['Hoparlör'], 6])
  await call('PATCH', '/admin/config', { castAddresses: '192.168.1.9' })
  await names()
  assert.equal(searches, 7, 'other addresses, other devices')
})

test('Chromecast: starts the receiver, loads, controls, and notices the end', async (t) => {
  const seen = []
  let send
  let status = { mediaSessionId: 7, playerState: 'PLAYING', currentTime: 3 }
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    send = (namespace, payload, source = 'receiver-0') => socket.write(encodeFrame({ source, destination: 'sender-gharmonize', namespace: `urn:x-cast:com.google.cast.${namespace}`, payload }))
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0)
        const { destination, payload } = decodeFrame(buffer.subarray(4, 4 + length))
        buffer = buffer.subarray(4 + length)
        seen.push([destination, payload.type, payload])
        const app = { appId: 'CC1AD845', sessionId: 's1', transportId: 't1' }
        if (['LAUNCH', 'SET_VOLUME', 'STOP'].includes(payload.type) && destination === 'receiver-0') send('receiver', { type: 'RECEIVER_STATUS', requestId: payload.requestId, status: { applications: payload.type === 'STOP' ? [] : [app], volume: { level: payload.volume?.level ?? 0.4 } } })
        else if (payload.type === 'LOAD' && payload.media.contentType === 'audio/bad') send('media', { type: 'LOAD_FAILED', requestId: payload.requestId }, 't1')
        else if (['LOAD', 'PLAY', 'PAUSE', 'SEEK', 'GET_STATUS'].includes(payload.type)) {
          if (payload.type === 'PAUSE') status = { ...status, playerState: 'PAUSED' }
          send('media', { type: 'MEDIA_STATUS', requestId: payload.requestId, status: [status] }, 't1')
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const driver = createCastDriver({ address: '127.0.0.1', port: server.address().port }, { connect: ({ address, port }) => net.connect(port, address) })
  const song = { url: 'http://192.168.1.3/a.flac', contentType: 'audio/flac', title: 'Gülpembe', artist: 'Barış Manço', album: 'X', duration: 200, startAt: 3 }
  assert.deepEqual([await driver.supports('audio/flac'), await driver.supports('audio/x-ape')], [true, false])
  await driver.load(song)
  const load = seen.find((x) => x[1] === 'LOAD')
  assert.deepEqual([load[0], load[2].media.metadata.title, load[2].currentTime], ['t1', 'Gülpembe', 3])
  let now = await driver.status()
  assert.deepEqual([now.state, now.volume, now.position >= 3], ['playing', 0.4, true])
  await driver.pause()
  assert.equal((await driver.status()).state, 'paused')
  await driver.setVolume(0.7)
  assert.equal((await driver.status()).volume, 0.7)
  send('heartbeat', { type: 'PING' })
  send('media', { type: 'MEDIA_STATUS', requestId: 0, status: [{ mediaSessionId: 7, playerState: 'IDLE', idleReason: 'FINISHED' }] }, 't1')
  await until(async () => (await driver.status()).ended === 'finished', 'finished')
  await assert.rejects(driver.load({ ...song, contentType: 'audio/bad' }), /LOAD_FAILED/)
  await driver.load(song)
  now = await driver.status()
  assert.equal(now.ended, null)
  send('receiver', { type: 'RECEIVER_STATUS', requestId: 0, status: { applications: [{ appId: 'other', sessionId: 's9' }] } })
  await until(async () => (await driver.status()).ended === 'taken', 'taken')
  await driver.close()
})
