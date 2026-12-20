package com.gharmonize.player.playback

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import com.gharmonize.player.data.Prefs
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.tanh

/**
 * 10-band graphic equalizer settings. The processing runs inside the player
 * (not the phone's audio effects), so it sounds the same on every device and
 * never touches other apps.
 */
object AudioEq {
  val FREQS = floatArrayOf(31f, 62f, 125f, 250f, 500f, 1000f, 2000f, 4000f, 8000f, 16000f)
  const val MAX_DB = 12f

  class Params(val enabled: Boolean, val gains: FloatArray, val autoPreamp: Boolean, val manualPreampDb: Float) {
    /** Boosts are compensated so they can't push the music into clipping. */
    val preampDb: Float get() = if (autoPreamp) -gains.fold(0f) { peak, db -> max(peak, db) } else manualPreampDb
    val isNeutral: Boolean get() = !enabled || (gains.all { it == 0f } && preampDb == 0f)
  }

  /** Preset id → gains (dB) for [FREQS]. "custom" keeps the user's own curve. */
  val PRESETS: List<Pair<String, FloatArray>> = listOf(
    "flat" to floatArrayOf(0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f),
    "soft" to floatArrayOf(0f, 0f, 0f, 0f, 0f, -0.5f, -1.5f, -3f, -2.5f, -1.5f),
    "bass_boost" to floatArrayOf(6f, 5.5f, 4.5f, 3f, 1.5f, 0f, 0f, 0f, 0f, 0f),
    "bass_reduce" to floatArrayOf(-6f, -5f, -4f, -2.5f, -1f, 0f, 0f, 0f, 0f, 0f),
    "treble_boost" to floatArrayOf(0f, 0f, 0f, 0f, 0f, 1f, 2.5f, 4f, 5f, 6f),
    "treble_reduce" to floatArrayOf(0f, 0f, 0f, 0f, 0f, -1f, -2.5f, -4f, -5f, -6f),
    "vocal" to floatArrayOf(-2f, -2f, -1f, 0.5f, 2.5f, 3.5f, 3.5f, 2f, 0.5f, -1f),
    "pop" to floatArrayOf(-1f, 0f, 1.5f, 3f, 3.5f, 2.5f, 1f, 0f, -0.5f, -1f),
    "rock" to floatArrayOf(4.5f, 3.5f, 2f, 0.5f, -1f, -1f, 0.5f, 2f, 3.5f, 4.5f),
    "electronic" to floatArrayOf(5f, 4.5f, 2f, 0f, -1.5f, 1f, 0.5f, 1.5f, 4f, 5f),
    "hiphop" to floatArrayOf(5f, 4.5f, 2f, 3f, -1f, -1f, 1f, -0.5f, 1.5f, 3f),
    "jazz" to floatArrayOf(3f, 2f, 1f, 2f, -1.5f, -1.5f, 0f, 1f, 2f, 3f),
    "classical" to floatArrayOf(4f, 3f, 2.5f, 2f, -1f, -1f, 0f, 2f, 3f, 3.5f),
    "acoustic" to floatArrayOf(3.5f, 3f, 2.5f, 1f, 1.5f, 1.5f, 2.5f, 3f, 2.5f, 1.5f),
    "loudness" to floatArrayOf(5f, 4f, 1.5f, 0f, -1f, 0f, -0.5f, 1f, 4f, 4.5f),
  )

  @Volatile internal var bypass = false
  @Volatile var params = Params(false, FloatArray(FREQS.size), true, 0f)
    private set
  @Volatile var preset: String = "flat"
    private set

  fun load(prefs: Prefs) {
    val gains = prefs.eqGains.takeIf { it.size == FREQS.size } ?: FloatArray(FREQS.size)
    params = Params(prefs.eqEnabled, gains, prefs.eqAutoPreamp, prefs.eqPreamp)
    preset = prefs.eqPreset
  }

  fun update(prefs: Prefs, next: Params, presetId: String = preset) {
    val gains = FloatArray(FREQS.size) { i -> next.gains.getOrElse(i) { 0f }.coerceIn(-MAX_DB, MAX_DB) }
    params = Params(next.enabled, gains, next.autoPreamp, next.manualPreampDb.coerceIn(-MAX_DB, 6f))
    preset = presetId
    prefs.saveGraphic(next.enabled, gains, next.autoPreamp, params.manualPreampDb, presetId)
  }
}

/**
 * Applies [AudioEq] to the decoded PCM (16-bit or float): peaking filters,
 * pre-amplification and a soft limiter that only acts on the loudest peaks.
 */
@OptIn(UnstableApi::class)
class EqualizerProcessor(private val stream: PlaybackStream = PlaybackStream()) : BaseAudioProcessor() {
  private var current = Bank()
  private var target = Bank()
  private var fadeFrames = 0
  private var fading = 0
  private var channel = 0
  private var boundary = 0
  private val budget = HrtfBudget()
  private val fragment = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder())
  internal val stagedBytes get() = fragment.position()

  override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat =
    if (supported(inputAudioFormat)) inputAudioFormat else AudioProcessor.AudioFormat.NOT_SET

  private fun supported(format: AudioProcessor.AudioFormat) =
    format.sampleRate > 0 && format.channelCount > 0 &&
      (format.encoding == C.ENCODING_PCM_16BIT || format.encoding == C.ENCODING_PCM_FLOAT)

  override fun onFlush(streamMetadata: AudioProcessor.StreamMetadata) {
    discard()
    boundary = stream.boundary
    if (!supported(inputAudioFormat)) return
    fadeFrames = maxOf(1, inputAudioFormat.sampleRate / 50)
    current.reserve(inputAudioFormat.channelCount)
    target.reserve(inputAudioFormat.channelCount)
  }

  private fun discard() {
    fragment.clear()
    budget.reset()
    channel = 0
    fading = 0
    current.params = null
    current.stage.clear()
    target.stage.clear()
    stream.layers = 0
    stream.activeIntensity = 0
    stream.activeSpatial = SpatialProfile.OFF
  }

  override fun onQueueEndOfStream() {
    // An incomplete final frame has no partner. Never manufacture a frame or drain echoes.
    fragment.clear()
  }

  override fun onReset() {
    discard()
    current = Bank()
    target = Bank()
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    val format = inputAudioFormat
    if (!supported(format) || !inputBuffer.hasRemaining()) return
    val floating = format.encoding == C.ENCODING_PCM_FLOAT
    val bytes = if (floating) 4 else 2
    val channels = format.channelCount
    val rate = format.sampleRate
    if (boundary != stream.boundary) {
      discard()
      boundary = stream.boundary
    }
    val p = AudioEq.params
    val profile = AutoEq.selected.value
    val effects = AudioTools.effects.value
    val tags = stream.info.tags
    val bypass = AudioEq.bypass
    if (bypass) {
      current.params = null
      fading = 0
    } else if (fading == 0 && effects.spatial == SpatialProfile.OFF &&
        current.effects === effects && current.params === p && current.profile === profile &&
        (effects.replay == ReplayMode.OFF || current.tags === tags) && current.dry) {
      copyDry(inputBuffer, bytes, channels, rate)
      return
    } else {
      val wasBinaural = current.spatial == SpatialProfile.BINAURAL_HRTF ||
        (fading > 0 && target.spatial == SpatialProfile.BINAURAL_HRTF)
      val headphones = (wasBinaural || effects.spatial == SpatialProfile.BINAURAL_HRTF) && stream.onHeadphones
      val spatial = if (effects.spatial != SpatialProfile.OFF &&
        effects.spatialStatus(rate, channels, headphones, stream.hrtfBudget, false) == SpatialStatus.ACTIVE)
          effects.spatial else SpatialProfile.OFF
      // A route loss is a hard boundary for headphone-only history.
      if (wasBinaural && !headphones) {
        current.params = null
        fading = 0
      }
      if (current.params == null) {
        budget.reset()
        current.prepare(rate, channels, p, profile, effects, tags, spatial)
      } else if (fading == 0 && channel == 0 && (current.params !== p || current.profile !== profile ||
          current.effects !== effects || current.spatial != spatial ||
          (effects.replay != ReplayMode.OFF && current.tags !== tags))) {
        budget.reset()
        target.prepare(rate, channels, p, profile, effects, tags, spatial)
        fading = fadeFrames * 2
      }
    }
    if (bypass || (current.dry && fading == 0)) {
      if (stream.layers != 0) stream.layers = 0
      if (stream.activeSpatial != SpatialProfile.OFF) {
        stream.activeSpatial = SpatialProfile.OFF
        stream.activeIntensity = 0
      }
      copyDry(inputBuffer, bytes, channels, rate)
      return
    }
    current.minRatio = 1.0
    target.minRatio = 1.0
    val paired = current.spatial != SpatialProfile.OFF ||
      (fading > 0 && target.spatial != SpatialProfile.OFF)
    val timed = current.spatial == SpatialProfile.BINAURAL_HRTF && fading == 0 && stream.hrtfBudget
    val start = if (timed) System.nanoTime() else 0L
    val unit = if (paired) bytes * 2 else bytes
    val total = inputBuffer.remaining() + stagedBytes
    // If bypass ended just after L, finish that raw frame before pairing.
    val prefix = if (paired && channel == 1 && total >= bytes) bytes else 0
    val size = prefix + (total - prefix) / unit * unit
    // Media3 may reuse capacity larger than this block, including after a seek.
    val out = replaceOutputBuffer(size)
    out.limit(size)
    if (prefix > 0) {
      copyPrefix(inputBuffer, out, prefix)
      channel = 0
    }
    inputBuffer.order(ByteOrder.nativeOrder())
    while (out.hasRemaining()) {
      val src = if (stagedBytes == 0) inputBuffer else {
        while (fragment.position() < unit) fragment.put(inputBuffer.get())
        fragment.flip()
        fragment
      }
      if (paired) {
        val l = read(src, floating)
        val r = read(src, floating)
        current.pair(l, r)
        var left = current.outLeft
        var right = current.outRight
        if (fading > 0) {
          target.pair(l, r)
          if (fading <= fadeFrames) {
            val weight = 1.0 - fading.toDouble() / fadeFrames
            left += (target.outLeft - left) * weight
            right += (target.outRight - right) * weight
          }
        }
        write(out, left, floating)
        write(out, right, floating)
      } else {
        val input = read(src, floating)
        var y = current.process(input, channel)
        if (fading > 0) {
          val next = target.process(input, channel)
          if (fading <= fadeFrames) y += (next - y) * (1.0 - fading.toDouble() / fadeFrames)
        }
        write(out, y, floating)
      }
      if (src === fragment) fragment.compact()
      if (paired || ++channel == channels) {
        channel = 0
        if (fading > 0 && --fading == 0) {
          val old = current
          current = target
          target = old
        }
      }
    }
    while (inputBuffer.hasRemaining()) fragment.put(inputBuffer.get())
    if (timed && budget.exceeded(size / (2 * bytes), rate, System.nanoTime() - start)) {
      stream.hrtfBudget = false
    }
    val layers = if (current.dry) 0 else current.layers
    if (stream.layers != layers) stream.layers = layers
    if (stream.activeSpatial != current.spatial) stream.activeSpatial = current.spatial
    val intensity = if (current.spatial == SpatialProfile.OFF) 0 else current.effects?.intensity ?: 0
    if (stream.activeIntensity != intensity) stream.activeIntensity = intensity
    stream.meter(size / bytes, rate * channels, minOf(current.minRatio, target.minRatio))
    out.flip()
  }

  private fun copyDry(input: ByteBuffer, bytes: Int, channels: Int, rate: Int) {
    val size = (input.remaining() + stagedBytes) / bytes * bytes
    val out = replaceOutputBuffer(size)
    out.limit(size)
    if (stagedBytes == 0 && size == input.remaining()) out.put(input)
    else {
      copyPrefix(input, out, size)
      while (input.hasRemaining()) fragment.put(input.get())
    }
    channel = (channel + size / bytes) % channels
    stream.meter(size / bytes, rate * channels, 1.0)
    out.flip()
  }

  private fun copyPrefix(input: ByteBuffer, out: ByteBuffer, size: Int) {
    val saved = minOf(stagedBytes, size)
    if (saved > 0) {
      fragment.flip()
      repeat(saved) { out.put(fragment.get()) }
      fragment.compact()
    }
    val end = input.limit()
    input.limit(input.position() + size - saved)
    out.put(input)
    input.limit(end)
  }

  private fun read(src: ByteBuffer, floating: Boolean): Double {
    if (!floating) return src.short / 32768.0
    val x = src.float.toDouble()
    return if (x.isFinite()) x else 0.0
  }

  private fun write(out: ByteBuffer, y: Double, floating: Boolean) {
    if (floating) out.putFloat(y.toFloat())
    else out.putShort((y * 32768).roundToInt().coerceIn(-32768, 32767).toShort())
  }

  // Run the new cascade for 20 ms to settle its delay lines, then crossfade
  // for 20 ms without delaying audio. Rapid edits coalesce while fading,
  // so a changed filter never inherits an unrelated band's delay elements.
  private class Bank {
    var params: AudioEq.Params? = null
    var profile: HeadphoneProfile? = null
    var effects: Effects? = null
    var tags: ReplayTags? = null
    private var mix = 0.0
    private var alpha = 0.0
    private var left = 0.0
    private var right = 0.0
    private var previousLeft = 0.0
    private val capacity = AudioEq.FREQS.size + 2 * HeadphoneProfile.MAX_FILTERS
    private val coef = DoubleArray(capacity * 5)
    private var state = DoubleArray(0)
    private var bands = 0
    var minRatio = 1.0
    private var gain = 1.0
    val stage = SpatialProcessor()
    var layers = 0
    var spatial = SpatialProfile.OFF
    var outLeft = 0.0
    var outRight = 0.0
    val dry get() = spatial == SpatialProfile.OFF && bands == 0 && gain == 1.0 && mix == 0.0

    fun reserve(channels: Int) {
      val needed = capacity * channels * 2
      if (state.size < needed) state = DoubleArray(needed)
    }

    fun prepare(rate: Int, channels: Int, p: AudioEq.Params, headphone: HeadphoneProfile?,
      settings: Effects, replay: ReplayTags, active: SpatialProfile = SpatialProfile.OFF,
      crossfeedHz: Int = active.crossfeedHz(settings.intensity)) {
      spatial = active
      effects = settings
      tags = replay
      mix = if (channels == 2 && spatial != SpatialProfile.BINAURAL_HRTF) settings.crossfeed.mix else 0.0
      alpha = 1.0 - kotlin.math.exp(-2.0 * PI * crossfeedHz / rate)
      left = 0.0
      right = 0.0
      previousLeft = 0.0
      state.fill(0.0)
      params = p
      profile = headphone
      bands = 0
      val graphicDb = if (p.enabled) p.preampDb.toDouble() else 0.0
      val parametric = settings.activePeq
      val replayGain = replay.gain(settings.replay) ?: 0.0
      val total = graphicDb + (headphone?.preampDb ?: 0.0) + (parametric?.preampDb ?: 0.0) +
        replayGain
      gain = 10.0.pow(total / 20.0)
      if (spatial != SpatialProfile.OFF) {
        // Crossfeed side response peaks at Nyquist due to its one-frame delay.
        val crossPeak = 1.0 + 2.0 * mix * alpha / (2.0 - alpha)
        gain /= stage.configure(rate, settings) * crossPeak
      } else stage.clear()
      layers = if (spatial != SpatialProfile.OFF) DspLayer.SPATIAL else 0
      if (mix > 0) layers = layers or DspLayer.CROSS
      if (replayGain != 0.0) layers = layers or DspLayer.REPLAY
      if (headphone != null) {
        for (i in headphone.filters.indices) {
          val f = headphone.filters[i]
          add(rate, f.type, f.hz, f.db, f.q)
        }
      }
      if (headphone != null && (bands > 0 || headphone.preampDb != 0.0)) layers = layers or DspLayer.AUTO
      val autoBands = bands
      if (parametric != null) {
        for (i in parametric.filters.indices) {
          val f = parametric.filters[i]
          add(rate, f.type, f.hz, f.db, f.q)
        }
      }
      if (parametric != null && (bands > autoBands || parametric.preampDb != 0.0)) layers = layers or DspLayer.PEQ
      val beforeGraphic = bands
      if (p.enabled) {
        for (i in AudioEq.FREQS.indices) {
          val hz = AudioEq.FREQS[i].toDouble()
          if (hz < rate * 0.45) add(rate, FilterType.PK, hz, p.gains[i].toDouble(), 1.41)
        }
      }
      if (bands > beforeGraphic || graphicDb != 0.0) layers = layers or DspLayer.GRAPHIC
    }

    // RBJ peaking and Q-based shelving biquads, normalized by a0.
    private fun add(rate: Int, type: FilterType, hz: Double, db: Double, q: Double) {
      if (db == 0.0 || hz >= rate * 0.5) return
      val a = 10.0.pow(db / 40.0)
      val w = 2 * PI * hz / rate
      val c = cos(w)
      val alpha = sin(w) / (2 * q)
      if (type == FilterType.PK) {
        store(1 + alpha * a, -2 * c, 1 - alpha * a, 1 + alpha / a, -2 * c, 1 - alpha / a)
      } else {
        val sign = if (type == FilterType.LSC) 1.0 else -1.0
        val beta = 2 * kotlin.math.sqrt(a) * alpha
        val plus = a + 1
        val minus = a - 1
        val b = plus - sign * minus * c
        val d = plus + sign * minus * c
        store(a * (b + beta), 2 * a * (sign * minus - plus * c), a * (b - beta),
          d + beta, -2 * (sign * minus + plus * c), d - beta)
      }
    }

    private fun store(b0: Double, b1: Double, b2: Double, a0: Double, a1: Double, a2: Double) {
      val i = bands++ * 5
      coef[i] = b0 / a0
      coef[i + 1] = b1 / a0
      coef[i + 2] = b2 / a0
      coef[i + 3] = a1 / a0
      coef[i + 4] = a2 / a0
    }

    // Evaluate the exact audio coefficients on demand, outside playback.
    fun response(w: Double, includeCrossfeed: Boolean): Double {
      val c = cos(w)
      val s = sin(w)
      val c2 = cos(2 * w)
      val s2 = sin(2 * w)
      var db = 20 * kotlin.math.log10(gain)
      if (includeCrossfeed && mix != 0.0) {
        // Single-channel response of 1 - mix * alpha * z^-1 / (1 - pole * z^-1).
        val pole = 1 - alpha
        val zero = pole + mix * alpha
        db += 10 * kotlin.math.log10((1 + zero * zero - 2 * zero * c) / (1 + pole * pole - 2 * pole * c))
      }
      for (b in 0 until bands) {
        val i = b * 5
        val nr = coef[i] + coef[i + 1] * c + coef[i + 2] * c2
        val ni = coef[i + 1] * s + coef[i + 2] * s2
        val dr = 1 + coef[i + 3] * c + coef[i + 4] * c2
        val di = coef[i + 3] * s + coef[i + 4] * s2
        db += 10 * kotlin.math.log10((nr * nr + ni * ni) / (dr * dr + di * di))
      }
      return db
    }

    fun pair(l: Double, r: Double) {
      if (spatial != SpatialProfile.OFF) {
        stage.process(l, r)
        outLeft = process(stage.left, 0)
        outRight = process(stage.right, 1)
      } else {
        outLeft = process(l, 0)
        outRight = process(r, 1)
      }
    }

    fun process(input: Double, channel: Int): Double {
      if (dry) return input
      // Exchange only the low-passed stereo difference. Mono stays unchanged
      // and the direct high frequencies keep unity gain. Both channels use
      // the same previous frame even when a buffer splits a stereo pair.
      var x = input
      if (mix > 0) {
        if (channel == 0) {
          previousLeft = left
          left += alpha * (input - left)
          x += mix * (right - previousLeft)
        } else {
          x += mix * (previousLeft - right)
          right += alpha * (input - right)
        }
      }
      x *= gain
      var s = channel * capacity * 2
      var c = 0
      while (c < bands * 5) {
        val y = coef[c] * x + state[s]
        state[s] = coef[c + 1] * x - coef[c + 3] * y + state[s + 1]
        state[s + 1] = coef[c + 2] * x - coef[c + 4] * y
        x = y
        c += 5
        s += 2
      }
      // Zero lookahead soft knee above about -1 dBFS.
      val magnitude = abs(x)
      if (magnitude <= 0.89) return x
      // Leave one 16-bit step on both sides, even when tanh rounds to 1.
      val width = 32767.0 / 32768.0 - 0.89
      val limited = 0.89 + width * tanh((magnitude - 0.89) / width)
      if (limited < minRatio * magnitude) minRatio = limited / magnitude
      return Math.copySign(limited, x)
    }
  }

  companion object {
    fun curve(rate: Int, graphic: AudioEq.Params, profile: HeadphoneProfile?, effects: Effects,
      includeCrossfeed: Boolean = false, crossfeedHz: Int = effects.spatial.crossfeedHz(effects.intensity)): FloatArray {
      val bank = Bank()
      bank.prepare(rate, 2, graphic, profile, effects, ReplayTags(), crossfeedHz = crossfeedHz)
      val top = minOf(20000.0, rate * 0.499)
      return FloatArray(129) { i ->
        val hz = 20.0 * (top / 20.0).pow(i / 128.0)
        bank.response(2 * PI * hz / rate, includeCrossfeed).toFloat()
      }
    }
  }
}
