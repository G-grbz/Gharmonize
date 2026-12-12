package com.gharmonize.player.playback

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioOutput
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.File
import java.lang.reflect.Proxy
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.*

@UnstableApi
class AutoEqTest {
  private val params = AudioEq::class.java.getDeclaredField("params").apply { isAccessible = true }
  private val original = AudioEq.params
  @Suppress("UNCHECKED_CAST")
  private val profile = AutoEq::class.java.getDeclaredField("selection").run {
    isAccessible = true
    get(AutoEq) as MutableStateFlow<HeadphoneProfile?>
  }
  private val originalProfile = profile.value
  private val neutral = AudioEq.Params(false, FloatArray(10), true, 0f)

  @Before fun setup() {
    params.set(AudioEq, neutral)
    profile.value = null
    AudioEq.bypass = false
  }

  @After fun restore() {
    params.set(AudioEq, original)
    profile.value = originalProfile
    AudioEq.bypass = false
  }

  private fun processor(encoding: Int = C.ENCODING_PCM_FLOAT, rate: Int = 48000) = EqualizerProcessor().apply {
    val format = AudioProcessor.AudioFormat(rate, 2, encoding)
    assertEquals(format, configure(format))
    assertTrue(isActive)
    flush(AudioProcessor.StreamMetadata.DEFAULT)
  }

  private fun buffer(bytes: Int) = ByteBuffer.allocateDirect(bytes).order(ByteOrder.nativeOrder())

  @Test fun unsupportedPcmNeverReadOrWrittenEvenAfterSwitch() {
    val eq = processor()
    for (encoding in listOf(C.ENCODING_PCM_8BIT, C.ENCODING_PCM_24BIT, C.ENCODING_PCM_32BIT)) {
      assertEquals(AudioProcessor.AudioFormat.NOT_SET, eq.configure(AudioProcessor.AudioFormat(44100, 2, encoding)))
      assertFalse(eq.isActive)
      eq.flush(AudioProcessor.StreamMetadata.DEFAULT)
      val input = buffer(13)
      eq.queueInput(input)
      assertEquals(0, input.position())
      assertFalse(eq.output.hasRemaining())
    }
  }

  @Test fun everyBundledProfileIsUniqueAndStableAtHighRate() {
    val profiles = AutoEq.catalog(File("src/main/assets/autoeq.txt").readText())
    assertTrue(profiles.size >= 78)
    assertEquals(profiles.size, profiles.distinctBy { it.id }.size)
    assertTrue(profiles.count { it.model == "Sennheiser HD 650" } >= 2)
    for (p in profiles) {
      profile.value = p
      val eq = processor(rate = 192000)
      val input = buffer(8192)
      input.putFloat(0, 0.25f)
      eq.queueInput(input)
      val out = eq.output
      assertEquals(input.capacity(), out.remaining())
      while (out.hasRemaining()) {
        assertTrue(abs(out.float) <= 1f)
        assertEquals(0f, out.float, 0f)
      }
    }
  }

  @Test fun referenceDacRatesPreserveFramesAndBypassSamples() {
    // Rates advertised by the CX31993+MAX97220. FLOAT is a Media3 format
    // here, independent of what the physical USB interface accepts.
    profile.value = AutoEq.catalog(File("src/main/assets/autoeq.txt").readText())
      .first { it.model == "Sennheiser HD 650" && it.source == "oratory1990" }
    params.set(AudioEq, AudioEq.Params(true, AudioEq.PRESETS.first { it.first == "rock" }.second, true, 0f))
    for (rate in listOf(8000, 16000, 32000, 44100, 48000, 96000, 192000, 384000)) {
      for (encoding in listOf(C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT)) {
        val eq = processor(encoding, rate)
        val floating = encoding == C.ENCODING_PCM_FLOAT
        val frames = rate / 4
        val source = buffer(frames * if (floating) 8 else 4)
        repeat(frames) { i ->
          val x = 0.75 * sin(2 * PI * 125 * i / rate)
          if (floating) source.putFloat(x.toFloat()).putFloat(-x.toFloat())
          else source.putShort((x * 32768).roundToInt().toShort()).putShort((-x * 32768).roundToInt().toShort())
        }
        source.flip()
        AudioEq.bypass = false
        eq.queueInput(source)
        val out = eq.output
        assertEquals(source.capacity(), out.remaining())
        var peak = 0.0
        while (out.hasRemaining()) {
          val left = if (floating) out.float.toDouble() else out.short / 32768.0
          val right = if (floating) out.float.toDouble() else out.short / 32768.0
          assertEquals(left, -right, 1.0 / 32768)
          peak = maxOf(peak, abs(left))
        }
        assertTrue("rate=$rate encoding=$encoding peak=$peak", peak in 0.01..0.99999)
        AudioEq.bypass = true
        source.rewind()
        eq.queueInput(source)
        source.rewind()
        assertEquals(source, eq.output)
      }
    }
  }

  @Test fun invalidProfilesFailClosed() {
    for (invalid in listOf("NaN", "Infinity", "-2", "0", "1000")) {
      assertThrows(IllegalArgumentException::class.java) {
        HeadphoneProfile.parse("demo", "lab", "Preamp: -2 dB\nFilter 1: ON PK Fc 999 Hz Gain 4 dB Q $invalid")
      }
    }
  }

  private fun measuredGain(type: FilterType, freq: Double, encoding: Int, graphic: Boolean): Double {
    val amp = 0.1
    profile.value = HeadphoneProfile("test", "source", -3.0, listOf(EqFilter(type, 1000.0, 6.0, 0.707)))
    params.set(AudioEq, AudioEq.Params(graphic, FloatArray(10).apply { this[5] = 6f }, false, 0f))
    val eq = processor(encoding)
    val floating = encoding == C.ENCODING_PCM_FLOAT
    val input = buffer(48000 * if (floating) 8 else 4)
    repeat(48000) { i ->
      val x = amp * sin(2 * PI * freq * i / 48000)
      if (floating) input.putFloat(x.toFloat()).putFloat(0f)
      else input.putShort((x * 32768).roundToInt().toShort()).putShort(0)
    }
    input.flip()
    eq.queueInput(input)
    val out = eq.output
    assertEquals(input.capacity(), out.remaining())
    out.position(out.limit() / 2)
    var power = 0.0
    while (out.hasRemaining()) {
      val x = if (floating) out.float.toDouble() else out.short / 32768.0
      power += x * x
      if (floating) assertEquals(0f, out.float, 0f) else assertEquals(0, out.short.toInt())
    }
    return 20 * log10(sqrt(power / 12000) / amp)
  }

  @Test fun preampShelvesAndCombinedPeaksInBothFormats() {
    for (encoding in listOf(C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT)) {
      assertEquals(9.0, measuredGain(FilterType.PK, 1000.0, encoding, true), 0.05)
      assertEquals(3.0, measuredGain(FilterType.LSC, 40.0, encoding, false), 0.05)
      assertEquals(-3.0, measuredGain(FilterType.LSC, 12000.0, encoding, false), 0.05)
      assertEquals(3.0, measuredGain(FilterType.HSC, 12000.0, encoding, false), 0.05)
      assertEquals(-3.0, measuredGain(FilterType.HSC, 40.0, encoding, false), 0.05)
    }
  }

  @Test fun dryToWetSmoothsAndCombinedHotSignalIsLimited() {
    val eq = processor()
    fun dc(frames: Int): ByteBuffer {
      val input = buffer(frames * 8)
      repeat(frames * 2) { input.putFloat(0.75f) }
      input.flip()
      eq.queueInput(input)
      return eq.output
    }
    dc(20)
    profile.value = HeadphoneProfile("test", "demo", 6.0, listOf(EqFilter(FilterType.LSC, 500.0, 6.0, 0.7)))
    params.set(AudioEq, AudioEq.Params(true, FloatArray(10) { 12f }, false, 6f))
    val output = dc(2500)
    var previous = 0.75f
    while (output.hasRemaining()) {
      val x = output.float
      assertEquals(x, output.float, 0f)
      assertTrue(abs(x) <= 1f)
      assertTrue(abs(previous - x) < 0.01)
      previous = x
    }
    assertTrue(previous > 0.98f)
  }

  @Test fun bypassPreservesRawBitsAndRestoresProfile() {
    profile.value = HeadphoneProfile("test", "demo", -6.0, listOf(EqFilter(FilterType.PK, 500.0, 1.0, 0.7)))
    for (encoding in listOf(C.ENCODING_PCM_FLOAT, C.ENCODING_PCM_16BIT)) {
      val eq = processor(encoding)
      fun samples() = buffer(16).apply {
        putInt(0x7fc01234).putInt(Int.MIN_VALUE).putInt(0x7fff7fff).putInt(0x40004000)
        flip()
      }
      eq.queueInput(samples())
      assertNotEquals(samples(), eq.output)
      AudioEq.bypass = true
      eq.queueInput(samples())
      assertEquals(samples(), eq.output)
      AudioEq.bypass = false
      eq.queueInput(samples())
      assertNotEquals(samples(), eq.output)
    }
  }

  @Test fun floatTrackPartialWritesNeverProcessTwice() {
    params.set(AudioEq, AudioEq.Params(true, FloatArray(10), false, -6f))
    val received = buffer(32)
    val track = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(AudioOutput::class.java)) { _, method, args ->
      check(method.name == "write")
      val pcm = args[0] as ByteBuffer
      repeat(2) { received.putFloat(pcm.float) }
      !pcm.hasRemaining()
    } as AudioOutput
    val sink = FloatEqOutput(track, 96000, 2)
    val source = buffer(32)
    repeat(8) { source.putFloat(0.5f) }
    source.flip()
    repeat(4) {
      assertEquals(it == 3, sink.write(source, 1, 0L))
      assertEquals((it + 1) * 8, source.position())
    }
    received.flip()
    repeat(8) { assertEquals(0.25059f, received.float, 0.0001f) }
  }
}
