package com.gharmonize.player.playback

import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sqrt

enum class SpatialProfile {
  OFF, CINEMA_WIDE, RESONANCE, PRECISION, IMMERSIVE_BASS, WARM_STUDIO, REFERENCE, BINAURAL_HRTF;

  companion object {
    fun saved(id: String?) = entries.firstOrNull { it.name == id } ?: OFF
  }
}

// Strong full-band overlap would narrow the same lower mids that the wide
// profiles spread. Retain the chosen bass mix and move its corner instead.
internal fun SpatialProfile.crossfeedHz(intensity: Int) = when (this) {
  SpatialProfile.CINEMA_WIDE, SpatialProfile.RESONANCE -> 700 - 5 * intensity.coerceIn(0, 100)
  else -> 700
}

internal class StereoKernel(val mid: DoubleArray, val side: DoubleArray)
internal fun interface HrtfSource {
  fun at(rate: Int): StereoKernel?
}

internal enum class SpatialStatus { OFF, ACTIVE, BYPASS, STEREO_ONLY, RATE, HEADPHONES, BUDGET, WAITING }

internal fun Effects.spatialStatus(rate: Int, channels: Int, headphones: Boolean, budget: Boolean,
  bypass: Boolean): SpatialStatus = when {
  bypass -> SpatialStatus.BYPASS
  spatial == SpatialProfile.OFF || intensity <= 0 -> SpatialStatus.OFF
  rate <= 0 -> SpatialStatus.WAITING
  channels != 2 -> SpatialStatus.STEREO_ONLY
  rate !in 8000..384000 -> SpatialStatus.RATE
  spatial != SpatialProfile.BINAURAL_HRTF -> SpatialStatus.ACTIVE
  !budget -> SpatialStatus.BUDGET
  rate != 44100 && rate != 48000 -> SpatialStatus.RATE
  !headphones -> SpatialStatus.HEADPHONES
  else -> SpatialStatus.ACTIVE
}

// Full-intensity recipe of a profile. Gains are added to the dry mid and side
// in three ranges split at bass and treble Hz. level keeps the loudness of
// ten varied songs within about 1 dB of the original, so a profile is judged
// by its space and not by being louder or quieter.
private class Recipe(val bass: Double, val treble: Double,
  val sideLow: Double = 0.0, val sideHigh: Double = 0.0, val sideTop: Double = 0.0,
  val midLow: Double = 0.0, val midBody: Double = 0.0, val midTop: Double = 0.0,
  val early: Double = 0.0, val late: Double = 0.0, val seconds: Double = 0.0,
  val delayMs: Double = 0.0, val damping: Double = 5000.0, val level: Double)

private fun recipe(profile: SpatialProfile) = when (profile) {
  SpatialProfile.CINEMA_WIDE -> Recipe(260.0, 5200.0, sideHigh = 0.80, sideTop = 0.25,
    early = 0.42, late = 0.34, seconds = 0.55, delayMs = 12.0, damping = 5200.0, level = 0.82)
  SpatialProfile.RESONANCE -> Recipe(210.0, 1700.0, sideHigh = 0.35,
    early = 0.40, late = 0.62, seconds = 1.5, delayMs = 21.0, damping = 3800.0, level = 0.79)
  SpatialProfile.PRECISION -> Recipe(190.0, 5200.0, sideHigh = 0.85, sideTop = 0.15, level = 0.87)
  SpatialProfile.IMMERSIVE_BASS -> Recipe(145.0, 5200.0, sideLow = -0.48, sideHigh = 0.60, sideTop = 0.10,
    midLow = 0.95, early = 0.34, late = 0.22, seconds = 0.40, delayMs = 10.0, damping = 4500.0, level = 0.61)
  SpatialProfile.WARM_STUDIO -> Recipe(250.0, 4200.0, sideHigh = 0.15, sideTop = -0.40,
    midLow = 0.12, midBody = 0.25, midTop = -0.38,
    early = 0.42, late = 0.26, seconds = 0.35, delayMs = 8.0, damping = 3000.0, level = 0.78)
  SpatialProfile.REFERENCE -> Recipe(450.0, 3100.0, sideLow = -0.10, sideHigh = -0.10, sideTop = -0.10,
    midBody = 0.42, midTop = 0.10, level = 0.85)
  SpatialProfile.BINAURAL_HRTF -> Recipe(260.0, 5200.0,
    early = 0.48, late = 0.34, seconds = 0.45, delayMs = 9.0, damping = 4800.0, level = 0.84)
  SpatialProfile.OFF -> null
}

private fun pole(hz: Double, rate: Double) = 1.0 - exp(-2 * PI * minOf(hz, rate * 0.42) / rate)

// A small room around the listener. Four wall reflections per channel reach
// the near ear first and the other ear later and duller. An eight-line delay
// network adds the decaying tail. The walls are deliberately not symmetric:
// centered vocals then differ between the ears, which is what moves them out
// of the head. Bass below 200 Hz stays dry. Runs near 48 kHz at any PCM rate.
private class Room {
  private val memory = FloatArray(12 * SIZE)
  private val walls = IntArray(8)
  private val lines = IntArray(8)
  private val feedback = DoubleArray(8)
  private val damped = DoubleArray(8)
  private val tail = DoubleArray(8)
  // High-pass, low-pass and shadow state for left, then right.
  private val tone = DoubleArray(6)
  private var step = 1
  private var count = 0
  private var sumLeft = 0.0
  private var sumRight = 0.0
  private var lastLeft = 0.0
  private var lastRight = 0.0
  private var nextLeft = 0.0
  private var nextRight = 0.0
  private var cursor = 0
  private var opening = 0.0
  private var ramp = 0.0
  private var delay = 0
  private var shadow = 0
  private var high = 0.0
  private var low = 0.0
  private var dull = 0.0
  private var damp = 0.0
  private var early = 0.0
  private var late = 0.0
  var left = 0.0
    private set
  var right = 0.0
    private set

  fun configure(pcmRate: Int, recipe: Recipe) {
    step = maxOf(1, (pcmRate / 48000.0).roundToInt())
    val rate = pcmRate.toDouble() / step
    fun frames(ms: Double) = (ms * rate / 1000).roundToInt()
    memory.fill(0f)
    damped.fill(0.0)
    tone.fill(0.0)
    count = 0
    cursor = 0
    // A profile can start in the middle of a loud passage. Open over 20 ms.
    opening = 0.0
    ramp = 50 / rate
    sumLeft = 0.0
    sumRight = 0.0
    lastLeft = 0.0
    lastRight = 0.0
    nextLeft = 0.0
    nextRight = 0.0
    high = pole(200.0, rate)
    low = pole(7500.0, rate)
    dull = pole(2600.0, rate)
    damp = pole(recipe.damping, rate)
    delay = frames(recipe.delayMs)
    shadow = frames(0.58)
    var energy = 0.0
    for (i in 0 until 8) {
      walls[i] = frames(WALL_MS[i])
      lines[i] = frames(LINE_MS[i])
      feedback[i] = 10.0.pow(-3 * LINE_MS[i] / 1000 / recipe.seconds)
      energy += 1 / (1 - feedback[i] * feedback[i])
    }
    early = recipe.early
    late = recipe.late * 1.4 / sqrt(energy)
  }

  fun process(l: Double, r: Double) {
    if (step == 1) {
      frame(l, r)
      left = nextLeft
      right = nextRight
      return
    }
    sumLeft += l
    sumRight += r
    count++
    val x = count.toDouble() / step
    left = lastLeft + (nextLeft - lastLeft) * x
    right = lastRight + (nextRight - lastRight) * x
    if (count == step) {
      lastLeft = nextLeft
      lastRight = nextRight
      frame(sumLeft / step, sumRight / step)
      sumLeft = 0.0
      sumRight = 0.0
      count = 0
    }
  }

  // Drop inaudible remainders before they turn into slow subnormal numbers.
  private fun settle(x: Double) = if (x < 1e-15 && x > -1e-15) 0.0 else x

  private fun store(input: Double, channel: Int) {
    val i = channel * 3
    tone[i] = settle(tone[i] + high * (input - tone[i]))
    tone[i + 1] = settle(tone[i + 1] + low * (input - tone[i] - tone[i + 1]))
    tone[i + 2] = settle(tone[i + 2] + dull * (tone[i + 1] - tone[i + 2]))
    memory[channel * SIZE + cursor] = tone[i + 1].toFloat()
    memory[(channel + 2) * SIZE + cursor] = tone[i + 2].toFloat()
  }

  private fun frame(l: Double, r: Double) {
    if (opening < 1) opening = minOf(1.0, opening + ramp)
    store(l * opening, 0)
    store(r * opening, 1)
    var a = 0.0
    var b = 0.0
    for (i in 0 until 8) {
      val channel = i shr 2
      val at = cursor - walls[i]
      val gain = WALL_GAIN[i and 3]
      val near = gain * memory[channel * SIZE + (at and MASK)]
      val far = 0.62 * gain * memory[(channel + 2) * SIZE + ((at - shadow) and MASK)]
      // Reflections alternate between the wall on the source's own side and the opposite one.
      if (channel xor (i and 1) == 0) {
        a += near
        b += far
      } else {
        b += near
        a += far
      }
    }
    var sum = 0.0
    for (i in 0 until 8) {
      val x = memory[(i + 4) * SIZE + ((cursor - lines[i]) and MASK)]
      damped[i] = settle(damped[i] + damp * (x - damped[i]))
      tail[i] = damped[i] * feedback[i]
      sum += tail[i]
    }
    sum *= 0.25
    val from = (cursor - delay) and MASK
    val inLeft = memory[from]
    val inRight = memory[SIZE + from]
    var c = 0.0
    var d = 0.0
    for (i in 0 until 8) {
      val x = if (i and 1 == 0) inLeft else inRight
      memory[(i + 4) * SIZE + cursor] = (tail[i] - sum + if (i and 2 == 0) x else -x).toFloat()
      c += if (i and 1 == 0) tail[i] else -tail[i]
      d += if (i and 2 == 0) tail[i] else -tail[i]
    }
    cursor = (cursor + 1) and MASK
    nextLeft = early * a + late * c
    nextRight = early * b + late * d
  }

  private companion object {
    // Longest line is 49.7 ms; the internal rate stays below 72 kHz.
    const val SIZE = 4096
    const val MASK = SIZE - 1
    val WALL_MS = doubleArrayOf(5.3, 11.9, 17.1, 23.7, 6.7, 10.1, 19.3, 22.3)
    val WALL_GAIN = doubleArrayOf(0.62, 0.50, 0.42, 0.34)
    val LINE_MS = doubleArrayOf(23.1, 26.9, 29.7, 33.1, 36.7, 41.3, 44.9, 49.7)
  }
}

// Owned by one bank. Shapes mid and side directly, or through the measured
// ear responses, and adds the room. The room allocates on first use only.
internal class SpatialProcessor {
  private var recipe: Recipe? = null
  private var wet = 0.0
  private var bass = 0.0
  private var treble = 0.0
  private var midLow = 0.0
  private var midBody = 0.0
  private var sideLow = 0.0
  private var sideBody = 0.0
  private var kernel: StereoKernel? = null
  private var history = DoubleArray(0)
  private var cursor = 0
  private var room: Room? = null
  private var reflecting = false
  var left = 0.0
    private set
  var right = 0.0
    private set

  fun clear() {
    cursor = 0
    midLow = 0.0
    midBody = 0.0
    sideLow = 0.0
    sideBody = 0.0
    kernel = null
    recipe = null
    reflecting = false
  }

  // Returns the divisor that keeps the loudness near the original. The
  // limiter behind it handles the remaining peaks.
  fun configure(rate: Int, settings: Effects, withRoom: Boolean = true): Double {
    clear()
    val next = recipe(settings.spatial) ?: return 1.0
    recipe = next
    wet = settings.intensity.coerceIn(0, 100) * 0.01
    bass = pole(next.bass, rate.toDouble())
    treble = pole(next.treble, rate.toDouble())
    if (settings.spatial == SpatialProfile.BINAURAL_HRTF) {
      val fir = requireNotNull(settings.hrtf?.at(rate))
      kernel = fir
      if (history.size != fir.mid.size * 2) history = DoubleArray(fir.mid.size * 2) else history.fill(0.0)
    }
    reflecting = withRoom && (next.early > 0 || next.late > 0)
    if (reflecting) (room ?: Room().also { room = it }).configure(rate, next)
    return 1.0 / (1.0 + wet * (next.level - 1.0))
  }

  fun process(l: Double, r: Double) {
    val p = recipe ?: run {
      left = l
      right = r
      return
    }
    val mid = (l + r) * 0.5
    val side = (l - r) * 0.5
    var m: Double
    var s: Double
    val fir = kernel
    if (fir == null) {
      midLow += bass * (mid - midLow)
      midBody += treble * (mid - midBody)
      sideLow += bass * (side - sideLow)
      sideBody += treble * (side - sideBody)
      m = mid + p.midLow * midLow + p.midBody * (midBody - midLow) + p.midTop * (mid - midBody)
      s = side + p.sideLow * sideLow + p.sideHigh * (side - sideLow) + p.sideTop * (side - sideBody)
    } else {
      // Mirrored ±55° virtual speakers diagonalize to two FIRs in M/S.
      val n = history.size
      if (cursor == 0) cursor = n
      cursor -= 2
      history[cursor] = mid
      history[cursor + 1] = side
      m = 0.0
      s = 0.0
      var j = cursor
      for (k in fir.mid.indices) {
        m += history[j] * fir.mid[k]
        s += history[j + 1] * fir.side[k]
        j += 2
        if (j == n) j = 0
      }
    }
    var a = m + s
    var b = m - s
    if (reflecting) {
      val space = room!!
      space.process(l, r)
      a += space.left
      b += space.right
    }
    left = l + wet * (a - l)
    right = r + wet * (b - r)
  }
}

// Three consecutive 100 ms windows over 25% of real time leave insufficient
// margin for the second player and decoder. Wall time includes scheduling.
internal class HrtfBudget {
  private var frames = 0
  private var elapsed = 0L
  private var slow = 0

  fun reset() {
    frames = 0
    elapsed = 0L
    slow = 0
  }

  fun exceeded(count: Int, rate: Int, nanos: Long): Boolean {
    frames += count
    elapsed += nanos
    if (frames < rate / 10) return false
    slow = if (elapsed > frames * 250_000_000L / rate) slow + 1 else 0
    frames = 0
    elapsed = 0L
    return slow >= 3
  }
}

// Optional settings preview. Excite one channel of the actual linear stage
// and evaluate its impulse at the ten band centers with Goertzel recurrences.
// 32 ms includes the last tap and >17 time constants of the slowest pole. The
// room is left out.
internal fun spatialResponse(rate: Int, effects: Effects): FloatArray {
  val stage = SpatialProcessor()
  // Reflections would only draw a dense comb here.
  val headroom = stage.configure(rate, effects, withRoom = false)
  val ears = effects.spatial == SpatialProfile.BINAURAL_HRTF
  val bands = AudioEq.FREQS
  val coef = DoubleArray(bands.size) { 2 * kotlin.math.cos(2 * PI * bands[it] / rate) }
  val prev = DoubleArray(2 * bands.size)
  val older = DoubleArray(prev.size)
  repeat(if (ears) 48 else rate * 32 / 1000) { frame ->
    stage.process(if (frame == 0) 1.0 else 0.0, 0.0)
    val a = if (ears) stage.left else stage.left + stage.right
    val b = if (ears) stage.right else stage.left - stage.right
    for (i in prev.indices) {
      val next = (if (i % 2 == 0) a else b) + coef[i / 2] * prev[i] - older[i]
      older[i] = prev[i]
      prev[i] = next
    }
  }
  return FloatArray(prev.size) { i ->
    val power = prev[i] * prev[i] + older[i] * older[i] - coef[i / 2] * prev[i] * older[i]
    (10 * kotlin.math.log10(maxOf(1e-9, power / (headroom * headroom)))).toFloat()
  }
}
