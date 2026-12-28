// The end of the queue: similar songs follow one picked song in every mode.
import test from 'node:test'
import assert from 'node:assert/strict'

class MediaElement extends EventTarget {
  constructor() { super(); this.dataset = {}; this.readyState = 4; this.currentTime = 0; this.paused = true }
  getAttribute(name) { return this[name] ?? null }
  removeAttribute(name) { delete this[name] }
  load() {}
  pause() { this.paused = true }
  async play() { this.paused = false }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

test('one picked song never stays alone in the queue', async (t) => {
  globalThis.window = new EventTarget()
  globalThis.document = new EventTarget()
  globalThis.Audio = MediaElement
  const realFetch = globalThis.fetch
  let id = 100
  let release = null
  let requests = 0
  globalThis.fetch = async (url) => {
    if (!String(url).includes('/autoplay')) return new Response('{}', { headers: { 'content-type': 'application/json' } })
    requests += 1
    if (release) await new Promise((resolve) => { release = resolve })
    const items = Array.from({ length: 3 }, () => ({ id: ++id, title: `Song ${id}`, artist: 'Other' }))
    return new Response(JSON.stringify({ items }), { headers: { 'content-type': 'application/json' } })
  }
  t.after(() => { globalThis.fetch = realFetch; delete globalThis.window; delete globalThis.document; delete globalThis.Audio })
  const { app } = await import('../public/player/js/app.js')
  const { Engine, fromTrack } = await import('../public/player/js/engine.js')
  app.prefs.autoplay = true
  const song = (n) => fromTrack({ id: n, title: `Picked ${n}`, artist: 'A' })
  const player = new Engine()

  await t.test('songs follow at once', async () => {
    player.play([song(1)])
    await tick()
    assert.equal(player.queue.length, 4)
  })
  await t.test('also with "repeat all", which repeats chosen lists only', async () => {
    player.repeat = 'all'
    player.play([song(2)])
    await tick()
    assert.equal(player.queue.length, 4)
    for (let i = 0; i < 3; i++) player.next()
    await tick()
    assert.equal(player.queue.length, 7, 'and goes on after the added songs')
    player.play([song(3), song(4)], 1)
    await tick()
    assert.equal(player.queue.length, 2)
    player.next()
    assert.equal(player.current.id, 3)
    player.repeat = 'off'
  })
  await t.test('"next" before the songs arrived waits for them and moves one song', async () => {
    release = () => {}
    player.play([song(5)])
    player.next()
    player.next()
    await tick()
    assert.equal(player.current.id, 5)
    const go = release
    release = null
    go()
    await tick()
    assert.equal(player.index, 1)
    assert.equal(player.queue.length, 4)
  })
  await t.test('shuffle switched on while they are on their way', async () => {
    release = () => {}
    player.play([song(6)])
    player.toggleShuffle()
    await tick()
    const go = release
    release = null
    go()
    await tick()
    assert.equal(player.queue.length, 4)
    player.toggleShuffle()
  })
  await t.test('"next" after the upcoming songs were cleared', async () => {
    player.play([song(7)])
    await tick()
    player.clearUpcoming()
    assert.equal(player.queue.length, 1)
    player.next()
    await tick()
    assert.equal(player.index, 1)
  })
  await t.test('not when switched off', async () => {
    app.prefs.autoplay = false
    const before = requests
    player.play([song(8)])
    player.next()
    await tick()
    assert.equal(requests, before)
    assert.equal(player.current.id, 8)
  })
})
