// These presets use the same bands and curves as the Android player.
const FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
const GAINS = {
  bass_boost: [6, 5.5, 4.5, 3, 1.5, 0, 0, 0, 0, 0],
  pop: [-1, 0, 1.5, 3, 3.5, 2.5, 1, 0, -.5, -1],
  rock: [4.5, 3.5, 2, .5, -1, -1, .5, 2, 3.5, 4.5],
  vocal: [-2, -2, -1, .5, 2.5, 3.5, 3.5, 2, .5, -1]
}

export const EQ_PRESETS = ['off', ...Object.keys(GAINS)]

export class PlaybackEqualizer {
  constructor(decks, preset) {
    this.decks = decks
    this.preset = EQ_PRESETS.includes(preset) ? preset : 'off'
    this.Context = globalThis.AudioContext || globalThis.webkitAudioContext
  }

  get supported() { return Boolean(this.Context) }

  setPreset(preset) {
    if (!this.supported || !EQ_PRESETS.includes(preset)) return
    this.preset = preset
    if (this.input) this.applyPreset()
    this.resume()
  }

  resume() {
    if (!this.supported || (!this.context && this.preset === 'off')) return
    try {
      this.context ??= new this.Context()
    } catch {
      this.Context = null
      return
    }
    // Keep native playback until the browser lets Web Audio run.
    if (this.context.state === 'running') this.connect()
    else this.context.resume().then(() => this.connect()).catch(() => {})
  }

  connect() {
    if (this.input || this.preset === 'off') return
    const ctx = this.context
    this.input = ctx.createGain()
    this.preamp = ctx.createGain()
    this.filters = FREQUENCIES.filter((hz) => hz < ctx.sampleRate * .45).map((hz) => {
      const filter = ctx.createBiquadFilter()
      filter.type = 'peaking'
      filter.frequency.value = hz
      filter.Q.value = 1.1
      return filter
    })
    let tail = this.preamp
    for (const filter of this.filters) tail = tail.connect(filter)
    tail.connect(ctx.destination)
    this.applyPreset()
    this.sources = this.decks.map((deck) => {
      const source = ctx.createMediaElementSource(deck)
      source.connect(this.input)
      return source
    })
  }

  applyPreset() {
    const gains = GAINS[this.preset]
    const active = Boolean(gains)
    if (active) {
      const used = gains.slice(0, this.filters.length)
      const now = this.context.currentTime
      this.preamp.gain.setTargetAtTime(10 ** (-Math.max(0, ...used) / 20), now, .015)
      this.filters.forEach((filter, i) => filter.gain.setTargetAtTime(used[i], now, .015))
    }
    if (active !== this.active) {
      this.input.disconnect()
      this.input.connect(active ? this.preamp : this.context.destination)
      this.active = active
    }
  }
}
