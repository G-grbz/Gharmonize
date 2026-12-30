// Playing on a speaker or TV: the server drives the device, this page is its
// remote control. While `engine.remote` is set, the engine's queue is the
// queue of the device and its buttons are sent there.

import { app, bus } from './app.js'
import { get, post, patch, del } from './api.js'
import { h, t, icon, clear, modal, spinner, toast, toastError, errorText } from './dom.js'
import { fromTrack } from './engine.js'

const POLL_MS = 1500
const HIDDEN_POLL_MS = 6000

class CastRemote {
  constructor(engine, session) {
    this.engine = engine
    this.closed = false
    this.commands = 0
    this.sent = ''
    this.localVolume = engine.volume
    this.read(session)
    this.clock = setInterval(() => { if (this.playing) this.emitTime() }, 500)
    this.onVisible = () => { if (!document.hidden) this.poll() }
    document.addEventListener('visibilitychange', this.onVisible)
    this.schedule()
  }

  get playing() { return this.state === 'playing' || this.state === 'loading' }
  get position() {
    const at = this.at + (this.state === 'playing' ? (performance.now() - this.readAt) / 1000 : 0)
    return this.duration ? Math.min(at, this.duration) : at
  }

  read(s) {
    this.device = s.device
    this.state = s.state
    this.at = s.position
    this.readAt = performance.now()
    this.duration = s.duration
    this.repeat = s.repeat
    // Muted here: the device is at 0, the level to return to is kept.
    if (s.volume !== null && !(this.engine.muted && !s.volume)) {
      this.engine.volume = s.volume
      this.engine.muted = false
    }
  }

  key(restart = false) {
    return restart ? '' : `${this.engine.index}:${this.engine.queue.map((x) => x.id).join()}`
  }

  emitTime() {
    bus.emit('player:time', { position: this.position, duration: this.engine.duration, buffered: 0 })
  }

  emit() {
    const e = this.engine
    e.loading = this.state === 'loading'
    e.emitState()
    bus.emit('player:volume', { volume: e.volume, muted: e.muted })
    this.emitTime()
  }

  // Answers of the server that were asked for before a newer command are old.
  async send(body) {
    const mine = ++this.commands
    try {
      const s = await patch('/cast/session', body)
      if (mine === this.commands) this.apply(s)
    } catch (error) {
      if (error?.code === 'CAST_ENDED') return this.ended()
      if (mine === this.commands) { toastError(error); this.poll() }
    }
  }

  apply(s) {
    if (this.closed || this.held) return
    if (!s.active) return this.ended(s.reason)
    const e = this.engine
    const moved = s.index !== e.index && e.queue[s.index]?.id === s.trackIds[s.index]
    this.read(s)
    if (moved) {
      e.index = s.index
      this.sent = this.key()
      bus.emit('player:track', e.current)
      bus.emit('player:queue', { queue: e.queue, index: e.index })
      e.prefetchAutoplay()
      if (e.sleep.endOfTrack) { e.setSleep(null); this.pause() }
    }
    this.emit()
  }

  schedule() {
    clearTimeout(this.timer)
    if (!this.closed) this.timer = setTimeout(() => this.poll(), document.hidden ? HIDDEN_POLL_MS : POLL_MS)
  }

  async poll() {
    const mine = this.commands
    try {
      const s = await get('/cast/session')
      if (mine === this.commands) this.apply(s)
    } catch {}
    this.schedule()
  }

  // ---- called by the engine -------------------------------------------------------

  load(startAt) {
    this.at = startAt || 0
    this.readAt = performance.now()
    this.state = 'loading'
    this.duration = this.engine.current?.duration || 0
    clearTimeout(this.syncTimer)
    this.sent = this.key()
    this.send({ action: 'queue', trackIds: this.engine.queue.map((x) => x.id), index: this.engine.index, restart: true })
    this.emit()
  }

  syncQueue() {
    clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => {
      const key = this.key()
      if (this.closed || key === this.sent || !this.engine.current) return
      this.sent = key
      this.send({ action: 'queue', trackIds: this.engine.queue.map((x) => x.id), index: this.engine.index })
    }, 250)
  }

  syncRepeat() {
    if (this.engine.repeat === this.repeat) return
    this.repeat = this.engine.repeat
    this.send({ action: 'repeat', repeat: this.repeat })
  }

  toggle() { if (this.playing) this.pause(); else this.play() }
  play() { this.state = 'playing'; this.readAt = performance.now(); this.send({ action: 'play' }); this.emit() }
  pause() { this.at = this.position; this.state = 'paused'; this.send({ action: 'pause' }); this.emit() }
  seek(seconds) { this.at = seconds; this.readAt = performance.now(); this.send({ action: 'seek', position: seconds }); this.emit() }
  setVolume(volume) {
    clearTimeout(this.volumeTimer)
    this.volumeTimer = setTimeout(() => this.send({ action: 'volume', volume }), 150)
  }

  detach() {
    if (this.closed) return
    const { position } = this
    this.closed = true
    for (const timer of [this.timer, this.syncTimer, this.volumeTimer]) clearTimeout(timer)
    clearInterval(this.clock)
    document.removeEventListener('visibilitychange', this.onVisible)
    const e = this.engine
    e.remote = null
    e.loading = false
    e.volume = this.localVolume
    e.pendingStart = position
    e.emitAll()
    bus.emit('cast', null)
  }

  // Taken over, switched off or out of reach: the queue stays here, paused.
  ended(reason) {
    if (this.closed) return
    this.detach()
    toast(t(['lost', 'failed'].includes(reason) ? 'player.cast.lost' : 'player.cast.ended', { name: this.device.name }))
  }
}

const libraryOnly = (items) => items.filter((x) => x.type === 'library')

function attach(session) {
  const e = app.player
  e.remote?.detach()
  e.remote = new CastRemote(e, session)
  e.remote.sent = e.remote.key()
  bus.emit('cast', session.device)
  bus.emit('player:track', e.current)
  e.emitQueue()
  e.remote.emit()
}

/** After opening the page: the device may still be playing. */
export async function resumeCast() {
  if (!app.status?.cast || app.player.remote) return
  try {
    const s = await get('/cast/session', { tracks: 1 })
    if (!s.active || app.player.playing) return
    const byId = new Map(s.tracks.map((x) => [x.id, x]))
    // Songs that are gone would shift the positions: leave such a queue alone.
    if (!s.trackIds.every((id) => byId.has(id))) return
    const e = app.player
    Object.assign(e, { queue: s.trackIds.map((id) => fromTrack(byId.get(id))), index: s.index, ordered: null, shuffle: false, repeat: s.repeat })
    attach(s)
    e.emitMode()
  } catch {}
}

async function startOn(device) {
  const e = app.player
  const wasRemote = Boolean(e.remote)
  const position = e.position
  const queue = libraryOnly(e.queue)
  if (!queue.length) { toast(t('player.cast.pickFirst')); return }
  const index = Math.max(0, queue.indexOf(e.current))
  if (!wasRemote) { e.pause(); e.flushPlay(false) }
  // Another device takes over: answers about the first one are ignored.
  const before = e.remote
  if (before) before.held = true
  const session = await post('/cast/session', { deviceId: device.id, trackIds: queue.map((x) => x.id).slice(0, 500), index, position: queue[index] === e.current ? position : 0, repeat: e.repeat }).finally(() => { if (before) before.held = false })
  e.remote?.detach()
  e.stopLocal()
  Object.assign(e, { queue: queue.slice(0, 500), index, ordered: null })
  attach(session)
}

async function playHere() {
  const remote = app.player.remote
  if (!remote) return
  const { playing } = remote
  remote.closed || remote.detach()
  const last = await del('/cast/session').catch(() => null)
  if (last?.position) app.player.pendingStart = last.position
  if (playing) app.player.toggle()
}

// The devices of the last look, shown at once when the dialog opens again.
let lastDevices = []

export function castDialog() {
  return modal({
    title: t('player.cast.title'),
    build: (close) => {
      const list = h('div', { class: 'cast-list' })
      const again = h('button', { type: 'button', class: 'btn btn--outline btn--sm', onclick: () => search(true) }, icon('refresh', { size: 16 }), t('player.cast.search'))
      const current = app.player.remote?.device?.id || null
      const row = (iconName, name, hint, active, run) => h('button', {
        type: 'button',
        class: ['cast-row', active && 'is-active'],
        onclick: async (e) => {
          if (active) return close()
          list.querySelectorAll('button').forEach((b) => { b.disabled = true })
          e.currentTarget.classList.add('is-busy')
          try { await run(); close() } catch (error) { toastError(error); search(true) }
        }
      }, icon(iconName, { size: 24 }), h('span', { class: 'cast-row__text' }, h('b', { text: name }), hint ? h('small', { class: 'muted', text: hint }) : null), active ? icon('check', { size: 18 }) : null)

      let round = 0
      // The server remembers the devices for a while; `fresh` looks again.
      async function search(fresh = false) {
        const mine = ++round
        again.disabled = true
        const paint = (devices, last = null) => clear(list).append(...[
          row('globe', t('player.cast.here'), null, !current, playHere),
          ...devices.map((d) => row('cast', d.name, [d.model, d.kind === 'cast' ? 'Chromecast' : 'DLNA'].filter(Boolean).join(' · '), d.id === current, () => startOn(d))),
          last
        ].filter(Boolean))
        const known = fresh ? [] : lastDevices
        paint(known, known.length ? null : h('div', { class: 'cast-list__wait' }, spinner(22), h('span', { class: 'muted', text: t('player.cast.searching') })))
        let items = []
        let problem = null
        try { ({ items } = await get('/cast/devices', fresh ? { fresh: 1 } : null)) } catch (error) { problem = errorText(error) }
        if (mine !== round) return
        again.disabled = false
        // Same list, or one was just chosen: leave the buttons alone.
        const same = items.length && items.map((d) => d.id).join() === known.map((d) => d.id).join()
        lastDevices = items
        if (same || list.querySelector('.is-busy')) return
        paint(items, items.length ? null : h('p', { class: 'muted', text: problem || t(app.isAdmin() ? 'player.cast.noneAdmin' : 'player.cast.none') }))
      }
      search()
      return h('div', { class: 'stack' }, list, h('p', { class: 'muted small', text: t('player.cast.hint') }), h('div', { class: 'row-actions' }, again))
    }
  })
}
