import test from 'node:test'
import assert from 'node:assert/strict'

class MediaElement extends EventTarget {
  constructor() {
    super()
    this.dataset = {}
    this.readyState = 4
    this.currentTime = 0
    this.paused = true
  }

  getAttribute(name) { return this[name] ?? null }
  removeAttribute(name) { delete this[name] }
  load() {}
  pause() { this.paused = true }
  async play() { this.paused = false }
}

test('library and preview decks stay separate across preload, crossfade and track changes', async (t) => {
  globalThis.window = new EventTarget()
  globalThis.document = new EventTarget()
  globalThis.Audio = MediaElement
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
    delete globalThis.Audio
  })
  const { app } = await import('../public/player/js/app.js')
  const { Engine, fromTrack, fromOnline } = await import('../public/player/js/engine.js')
  app.prefs.autoplay = false
  const player = new Engine()
  t.after(() => player.finishFade())
  const first = fromTrack({ id: 1, title: 'Library song' })
  const preview = fromOnline({ id: '5', provider: 'deezer', previewUrl: 'https://cdn.example/preview' })
  const last = fromTrack({ id: 2, title: 'Another library song' })
  player.play([first, preview, last])
  player.preloadNext()
  const libraryDeck = player.audio
  const previewDeck = player.b
  assert.ok(player.equalizer.decks.includes(libraryDeck))
  assert.ok(!player.equalizer.decks.includes(previewDeck))
  assert.equal(previewDeck.src, '/api/player/online/preview/deezer/5')

  player.startCrossfade(2)
  player.preloadNext()
  assert.equal(player.audio, previewDeck)
  assert.equal(player.fade.outgoing, libraryDeck)
  assert.equal(libraryDeck.src, '/api/player/stream/1')
  player.finishFade()
  player.preloadNext()
  player.next()
  assert.equal(player.audio, libraryDeck)
  assert.equal(libraryDeck.src, '/api/player/stream/2')
  assert.equal(previewDeck.getAttribute('src'), null)
})
