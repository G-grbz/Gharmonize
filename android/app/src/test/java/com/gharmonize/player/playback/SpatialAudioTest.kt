package com.gharmonize.player.playback

import android.content.SharedPreferences
import android.media.AudioDeviceInfo
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioOutput
import com.gharmonize.player.data.Prefs
import java.lang.reflect.Proxy
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.*
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

@UnstableApi
class SpatialAudioTest {
  @Suppress("UNCHECKED_CAST")
  private fun <T> flow(owner: Any, field: String) = owner.javaClass.getDeclaredField(field).run {
    isAccessible = true
    get(owner) as MutableStateFlow<T>
  }
  private val settings = flow<Effects>(AudioTools, "active")
  private val selection = flow<HeadphoneProfile?>(AutoEq, "selection")
  private val params = AudioEq::class.java.getDeclaredField("params").apply { isAccessible = true }
  private val old = settings.value
  private val auto = selection.value
  private val graphic = AudioEq.params
  private val bypass = AudioEq.bypass
  private val rates = listOf(44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000)
  private val cinema = Effects(spatial = SpatialProfile.CINEMA_WIDE, intensity = 100)
  private val binaural = cinema.copy(spatial = SpatialProfile.BINAURAL_HRTF)

  @Before fun setup() {
    AudioEq.bypass = false
    params.set(AudioEq, AudioEq.Params(false, FloatArray(10), true, 0f))
    selection.value = null
    settings.value = cinema
  }

  @After fun restore() {
    AudioEq.bypass = bypass
    params.set(AudioEq, graphic)
    settings.value = old
    selection.value = auto
  }

  private fun buffer(size: Int) = ByteBuffer.allocateDirect(size).order(ByteOrder.nativeOrder())
  private fun processor(rate: Int = 48000, encoding: Int = C.ENCODING_PCM_FLOAT,
    channels: Int = 2, stream: PlaybackStream = PlaybackStream()) = EqualizerProcessor(stream).apply {
    val format = AudioProcessor.AudioFormat(rate, channels, encoding)
    assertEquals(format, configure(format))
    flush(AudioProcessor.StreamMetadata.DEFAULT)
  }
  private fun EqualizerProcessor.render(x: ByteBuffer): ByteBuffer {
    queueInput(x)
    assertFalse(x.hasRemaining())
    return output
  }
  private fun impulse(frames: Int) = buffer(frames * 8).apply { putFloat(0, 0.25f) }

  @Test fun rawBitsAndUnsupportedInput() {
    val bits = buffer(32).apply {
      putInt(0x7fc01234).putInt(Int.MIN_VALUE).putInt(0x7f800000).putInt(-1)
      rewind()
    }
    for (encoding in listOf(C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT)) {
      for (config in listOf(Effects(), cinema.copy(intensity = 0), binaural.copy(intensity = 0))) {
        settings.value = config
        assertEquals(bits.duplicate(), processor(encoding = encoding).render(bits.duplicate()))
      }
      settings.value = cinema
      val eq = processor(encoding = encoding)
      eq.render(impulse(2))
      AudioEq.bypass = true
      assertEquals(bits.duplicate(), eq.render(bits.duplicate()))
      AudioEq.bypass = false
      assertEquals(buffer(8000), eq.render(buffer(8000)))
      assertNotEquals(impulse(8), eq.render(impulse(8)))
    }
    val eq = processor()
    for (encoding in listOf(C.ENCODING_PCM_8BIT, C.ENCODING_PCM_24BIT, C.ENCODING_PCM_32BIT)) {
      assertEquals(AudioProcessor.AudioFormat.NOT_SET, eq.configure(AudioProcessor.AudioFormat(48000, 2, encoding)))
      assertFalse(eq.isActive)
      eq.flush(AudioProcessor.StreamMetadata.DEFAULT)
      eq.queueInput(bits)
      assertEquals(0, bits.position())
      assertEquals(0, eq.output.remaining())
    }
  }

  @Test fun monoAndMultichannelRetainIndependentEq() {
    for (channels in listOf(1, 6, 8)) {
      val samples = impulse(3 * channels)
      assertEquals(samples, processor(channels = channels).render(samples.duplicate()))
      params.set(AudioEq, AudioEq.Params(true, FloatArray(10), false, -6f))
      val result = processor(channels = channels).render(samples.duplicate())
      assertEquals(0.1253f, result.float, 0.0001f)
      while (result.hasRemaining()) assertEquals(0f, result.float, 0f)
      params.set(AudioEq, AudioEq.Params(false, FloatArray(10), true, 0f))
    }
  }

  @Test fun arbitraryByteSplitsMatchOneBlockIncludingShortFinalBlock() {
    for (encoding in listOf(C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT)) {
      val input = buffer(16384)
      repeat(4096) { input.putFloat(sin(it * 0.33).toFloat()) }
      input.flip()
      val reference = processor(encoding = encoding).render(input.duplicate())
      val eq = processor(encoding = encoding)
      val joined = buffer(input.remaining())
      for (size in listOf(1, 2, 3, 7, 5, 33, 512, 1, 8192, 32, 1, 7595)) {
        input.limit(min(input.capacity(), input.position() + size))
        joined.put(eq.render(input))
      }
      input.limit(input.capacity())
      joined.put(eq.render(input))
      assertEquals(reference, joined.flip())
      eq.render(buffer(1))
      eq.queueEndOfStream()
      assertTrue(eq.isEnded)
      assertEquals(0, eq.stagedBytes)
    }
  }

  @Test fun floatSinkKeepsPartialWritesAndProcessesOnlyOnce() {
    val data = impulse(128)
    val reference = processor().render(data.duplicate())
    val actual = buffer(data.capacity())
    val track = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(AudioOutput::class.java)) { _, method, args ->
      check(method.name == "write")
      val pcm = args[0] as ByteBuffer
      repeat(min(8, pcm.remaining())) { actual.put(pcm.get()) }
      !pcm.hasRemaining()
    } as AudioOutput
    val sink = FloatEqOutput(track, 48000, 2)
    for (end in listOf(3, 15, 16, 128, 1024)) {
      data.limit(end)
      var calls = 0
      while (!sink.write(data, 1, 0)) assertTrue(++calls < 140)
      assertEquals(end, data.position())
    }
    assertEquals(reference, actual.flip())
    data.clear()
    actual.clear()
    assertFalse(sink.write(data, 1, 0))
    val tail = data.duplicate()
    AudioEq.bypass = true
    while (!sink.write(data, 1, 0)) assertTrue(data.hasRemaining())
    actual.flip().position(8)
    assertEquals(tail, actual)
  }

  @Test fun midFrameBypassReturnNeverPairsRightWithNextLeft() {
    val eq = processor()
    val input = impulse(3)
    input.putFloat(4, 0.125f).putFloat(8, -0.5f)
    AudioEq.bypass = true
    val left = eq.render(input.duplicate().apply { limit(4) })
    assertEquals(0.25f, left.float, 0f)
    AudioEq.bypass = false
    val rest = eq.render(input.duplicate().apply { position(4) })
    assertEquals(0.125f, rest.float, 0f)
    assertEquals(processor().render(input.apply { position(8) }), rest)
  }

  @Test fun ratesPreserveFramesAndRejectUnstableSamples() {
    val stream = PlaybackStream().apply { headphones = true }
    for (profile in SpatialProfile.entries.drop(1)) {
      settings.value = cinema.copy(spatial = profile)
      for (rate in rates) {
        val eq = processor(rate, stream = stream)
        val frames = rate / 40
        val input = impulse(frames)
        input.putFloat(8, Float.NaN).putFloat(12, Float.NEGATIVE_INFINITY)
        val out = eq.render(input)
        assertEquals(frames * 8, out.remaining())
        if (profile == SpatialProfile.BINAURAL_HRTF && rate > 48000) {
          assertEquals(SpatialProfile.OFF, stream.activeSpatial)
          assertTrue(out.getFloat(8).isNaN())
          continue
        }
        assertEquals(profile, stream.activeSpatial)
        assertTrue(out.getFloat(0) > 0f)
        while (out.hasRemaining()) assertTrue(abs(out.float) <= 1f)
        if (profile == SpatialProfile.PRECISION || profile == SpatialProfile.REFERENCE)
          assertTrue(abs(out.getFloat(out.limit() - 4)) < 1e-5f)
      }
    }
  }

  @Test fun impulseTimingAndHeadphoneFallbackRestoreCrossfeed() {
    assertFalse(headphoneRoute(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER))
    assertFalse(headphoneRoute(AudioDeviceInfo.TYPE_BLE_SPEAKER))
    assertFalse(headphoneRoute(null))
    assertTrue(headphoneRoute(AudioDeviceInfo.TYPE_USB_HEADSET))
    assertTrue(headphoneRoute(AudioDeviceInfo.TYPE_WIRED_HEADPHONES))
    settings.value = binaural.copy(crossfeed = Crossfeed.STRONG)
    for (rate in listOf(44100, 48000)) {
      val stream = PlaybackStream().apply { headphones = true }
      val eq = processor(rate, stream = stream)
      val response = eq.render(impulse(128))
      assertEquals(SpatialProfile.BINAURAL_HRTF, stream.activeSpatial)
      assertEquals(0, stream.layers and DspLayer.CROSS)
      val lag = if (rate == 44100) 21 else 23
      repeat(lag) { assertEquals(0f, response.getFloat(8 * it + 4), 1e-6f) }
      val far = abs(response.getFloat(8 * lag + 4))
      assertTrue("$rate $far", far > 0.01f && far < response.getFloat(0))
      eq.render(impulse(1))
      stream.headphones = false
      assertEquals(buffer(512), eq.render(buffer(512)))
      assertEquals(DspLayer.CROSS, stream.layers)
      assertEquals(SpatialProfile.OFF, stream.activeSpatial)
      stream.headphones = true
      eq.render(buffer(rate))
      assertEquals(SpatialProfile.BINAURAL_HRTF, stream.activeSpatial)
      settings.value = settings.value.copy(spatial = SpatialProfile.OFF)
      eq.render(buffer(rate))
      assertEquals(DspLayer.CROSS, stream.layers)
      assertEquals(Crossfeed.STRONG, settings.value.crossfeed)
      settings.value = binaural.copy(crossfeed = Crossfeed.STRONG)
    }
    assertEquals(SpatialStatus.BUDGET, binaural.spatialStatus(48000, 2, true, false, false))
    assertEquals(SpatialStatus.RATE, binaural.spatialStatus(96000, 2, true, true, false))
    assertEquals(SpatialStatus.BYPASS, binaural.spatialStatus(48000, 2, true, true, true))
  }

  @Test fun wideningPreservesCenterAndMakesSideFrequencyDependent() {
    val stage = SpatialProcessor()
    for (profile in listOf(SpatialProfile.CINEMA_WIDE, SpatialProfile.RESONANCE, SpatialProfile.PRECISION)) {
      stage.configure(48000, cinema.copy(spatial = profile), withRoom = false)
      repeat(2000) {
        val x = sin(0.05 * it)
        stage.process(x, x)
        assertEquals(x, stage.left, 1e-10)
        assertEquals(x, stage.right, 1e-10)
      }
      fun rms(hz: Double): Double {
        stage.configure(48000, cinema.copy(spatial = profile), withRoom = false)
        var energy = 0.0
        repeat(9600) {
          val side = sin(2 * PI * hz * it / 48000)
          stage.process(0.1 + side, 0.1 - side)
          assertEquals(0.2, stage.left + stage.right, 1e-10)
          if (it >= 4800) energy += (stage.left - 0.1).pow(2)
        }
        return sqrt(energy / 2400)
      }
      assertTrue(rms(4000.0) > rms(40.0) + 0.04)
    }
    stage.configure(48000, cinema.copy(spatial = SpatialProfile.IMMERSIVE_BASS), withRoom = false)
    repeat(2000) { stage.process(1.0, 0.0) }
    assertEquals(1.95, stage.left + stage.right, 1e-6)
    assertEquals(0.52, stage.left - stage.right, 1e-6)
  }

  private val rooms = listOf(SpatialProfile.CINEMA_WIDE, SpatialProfile.RESONANCE, SpatialProfile.IMMERSIVE_BASS,
    SpatialProfile.WARM_STUDIO, SpatialProfile.BINAURAL_HRTF)

  // Repeatable noise with equal parts of center and side content.
  private fun noise(frames: Int, center: Boolean = false): DoubleArray {
    val random = java.util.Random(5)
    return DoubleArray(frames * 2).also {
      for (i in 0 until frames) {
        val mid = random.nextGaussian() * 0.1
        val side = if (center) 0.0 else random.nextGaussian() * 0.1
        it[2 * i] = mid + side
        it[2 * i + 1] = mid - side
      }
    }
  }

  @Test fun roomSeparatesTheEarsEvenForCenteredVocals() {
    // With widening alone a mono voice stays identical in both ears, so
    // headphones keep it inside the head however strong the profile is.
    val input = noise(48000, center = true)
    for (profile in rooms) {
      val stage = SpatialProcessor()
      stage.configure(48000, cinema.copy(spatial = profile, intensity = 70))
      var difference = 0.0
      var total = 0.0
      for (i in 0 until 48000) {
        stage.process(input[2 * i], input[2 * i + 1])
        difference += (stage.left - stage.right).pow(2)
        total += stage.left.pow(2) + stage.right.pow(2)
      }
      assertTrue("$profile ${difference / total}", difference / total > 0.02)
    }
  }

  @Test fun roomDecaysAtEveryRateAndKeepsBassDry() {
    for (profile in rooms) for (rate in if (profile == SpatialProfile.BINAURAL_HRTF) listOf(44100, 48000) else rates) {
      val stage = SpatialProcessor()
      stage.configure(rate, cinema.copy(spatial = profile))
      fun energy(frames: Int): Double {
        var sum = 0.0
        repeat(frames) {
          stage.process(0.0, 0.0)
          sum += stage.left.pow(2) + stage.right.pow(2)
        }
        return sum / frames
      }
      val random = java.util.Random(3)
      repeat(rate / 20) { stage.process(random.nextGaussian() * 0.2, random.nextGaussian() * 0.2) }
      val start = energy(rate / 10)
      assertTrue("$profile $rate $start", start > 1e-6)
      energy(rate * 5 / 2)
      assertTrue("$profile $rate", energy(rate / 10) < start * 1e-5)
      var bass = 0.0
      var direct = 0.0
      val plain = SpatialProcessor()
      stage.configure(rate, cinema.copy(spatial = profile))
      plain.configure(rate, cinema.copy(spatial = profile), withRoom = false)
      repeat(rate) {
        val x = sin(2 * PI * 40 * it / rate)
        stage.process(x, x)
        plain.process(x, x)
        if (it > rate / 2) {
          bass += (stage.left - plain.left).pow(2)
          direct += plain.left.pow(2)
        }
      }
      assertTrue("$profile $rate", bass < direct * 0.15)
    }
  }

  @Test fun binauralKeepsVocalColorAndAddsWidth() {
    for (rate in listOf(44100, 48000)) {
      val kernel = Kemar.at(rate)!!
      fun gain(taps: DoubleArray, hz: Double): Double {
        var re = 0.0
        var im = 0.0
        taps.forEachIndexed { i, x ->
          re += x * cos(2 * PI * hz * i / rate)
          im += x * sin(2 * PI * hz * i / rate)
        }
        return 10 * log10(re * re + im * im)
      }
      var hz = 100.0
      while (hz < 12000) {
        assertTrue("$rate $hz ${gain(kernel.mid, hz)}", abs(gain(kernel.mid, hz)) < 3.0)
        hz *= 1.12
      }
      assertTrue(gain(kernel.side, 700.0) > 2.0)
    }
  }

  @Test fun measuredSpatialCurveSeparatesCenterSideAndEars() {
    for (rate in rates) {
      val points = spatialResponse(rate, cinema)
      val center = (20 * log10(0.82)).toFloat()
      for (band in 0..9) assertEquals(center, points[band * 2], 0.001f)
      assertTrue(points[17] > points[1])
      assertTrue(points.all { it.isFinite() && it < 6f })
    }
    val ears = spatialResponse(48000, binaural)
    assertTrue(ears[16] > ears[17])
  }

  @Test fun rapidEditsSettleBeforeFadeAndCombinedGainIsLimited() {
    settings.value = Effects()
    val stream = PlaybackStream().apply {
      info = StreamInfo(tags = ReplayTags(track = 8.0))
      metering = true
    }
    val eq = processor(stream = stream)
    fun dc(frames: Int) = eq.render(buffer(frames * 8).apply {
      repeat(2 * frames) { putFloat(0.6f) }
      flip()
    })
    dc(1)
    settings.value = cinema
    val warm = dc(960)
    while (warm.hasRemaining()) assertEquals(0.6f, warm.float, 0f)
    settings.value = binaural
    settings.value = cinema.copy(spatial = SpatialProfile.WARM_STUDIO, intensity = 33)
    var last = 0.6f
    repeat(4) {
      val block = dc(960)
      while (block.hasRemaining()) {
        val next = block.float
        assertEquals(next, block.float, 0.015f) // the room differs per ear
        assertTrue(abs(next - last) < 0.002f)
        last = next
      }
    }
    assertEquals(SpatialProfile.WARM_STUDIO, stream.activeSpatial)
    val hot = HeadphoneProfile("T", "Test", 4.0, listOf(EqFilter(FilterType.LSC, 500.0, 6.0, 0.7)))
    selection.value = hot
    params.set(AudioEq, AudioEq.Params(true, FloatArray(10) { 6f }, false, 6f))
    settings.value = cinema.copy(parametric = hot, replay = ReplayMode.TRACK, crossfeed = Crossfeed.STRONG)
    val result = dc(16000)
    while (result.hasRemaining()) assertTrue(abs(result.float) < 1f)
    assertTrue(stream.reduction < 1.0)
    assertEquals(63, stream.layers)
  }

  @Test fun helperIsIndependentAndBoundariesDropAllHistory() {
    for (config in listOf(cinema, binaural)) {
      settings.value = config
      val stream = PlaybackStream().apply { headphones = true }
      val main = processor(stream = stream)
      val helper = processor(stream = PlaybackStream().apply { headphones = true })
      main.render(impulse(1))
      assertEquals(buffer(8192), helper.render(buffer(8192)))
      assertNotEquals(buffer(8192), main.render(buffer(8192)))
      main.render(impulse(1))
      stream.boundary++
      assertEquals(buffer(8192), main.render(buffer(8192)))
      main.render(impulse(1))
      main.render(buffer(3))
      main.flush(AudioProcessor.StreamMetadata.DEFAULT)
      assertEquals(buffer(8192), main.render(buffer(8192)))
      main.render(impulse(1))
      main.reset()
      main.configure(AudioProcessor.AudioFormat(44100, 2, C.ENCODING_PCM_FLOAT))
      main.flush(AudioProcessor.StreamMetadata.DEFAULT)
      assertEquals(buffer(8192), main.render(buffer(8192)))
    }
  }

  @Test fun sustainedOverloadOnlyAndAmbiguousOutputConsent() {
    val budget = HrtfBudget()
    repeat(2) { assertFalse(budget.exceeded(4800, 48000, 26000000L)) }
    assertFalse(budget.exceeded(4800, 48000, 1000000L))
    repeat(29) { assertFalse(budget.exceeded(480, 48000, 2800000L)) }
    assertTrue(budget.exceeded(480, 48000, 2800000L))
    assertTrue(needsHeadphoneConfirmation(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP))
    assertTrue(needsHeadphoneConfirmation(AudioDeviceInfo.TYPE_USB_DEVICE))
    assertFalse(needsHeadphoneConfirmation(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER))
    val stream = PlaybackStream().apply { confirmedRoute = { 42 } }
    stream.routeId = 42
    assertTrue(stream.onHeadphones)
    stream.routeId = 43
    assertFalse(stream.onHeadphones)
  }

  @Test fun cinemaWithPeqAndStrongCrossfeedPreservesWidthAndRestoresOriginalBassMix() {
    val peq = HeadphoneProfile("Manual", "PEQ", -3.0, listOf(EqFilter(FilterType.PK, 800.0, 3.0, 1.0)))
    val stream = PlaybackStream().apply { headphones = true }
    val eq = processor(encoding = C.ENCODING_PCM_16BIT, stream = stream)
    fun ratio(profile: SpatialProfile): Double {
      settings.value = cinema.copy(spatial = profile, crossfeed = Crossfeed.STRONG, parametric = peq)
      val input = buffer(4800 * 4)
      repeat(4800) { i ->
        val x = (sin(2 * PI * 500 * i / 48000) * 8000).toInt()
        input.putShort(x.toShort()).putShort(0)
      }
      input.flip()
      val out = eq.render(input)
      assertTrue(stream.layers and DspLayer.PEQ != 0)
      assertTrue(stream.layers and DspLayer.CROSS != 0)
      out.position(2400 * 4)
      var mid = 0.0
      var side = 0.0
      while (out.hasRemaining()) {
        val l = out.short.toDouble()
        val r = out.short.toDouble()
        mid += (l + r).pow(2)
        side += (l - r).pow(2)
      }
      return 10 * log10(side / mid)
    }
    val before = ratio(SpatialProfile.OFF)
    val wide = ratio(SpatialProfile.CINEMA_WIDE)
    assertTrue("500 Hz side/center, $before to $wide dB", wide > before + 4.0)
    assertEquals(before, ratio(SpatialProfile.OFF), 0.01)
    assertEquals(Crossfeed.STRONG, settings.value.crossfeed)
    assertEquals(700, SpatialProfile.CINEMA_WIDE.crossfeedHz(0))
    assertEquals(700, SpatialProfile.PRECISION.crossfeedHz(100))
  }

  @Test fun usbConsentSurvivesTrackRecreationOnlyForTheSameRoute() {
    val s = UsbState(confirmedRouteId = 42)
    assertFalse(s.confirmedHeadphones) // no observed route yet
    assertEquals(42, s.confirmationFor(null))
    assertEquals(42, s.confirmationFor(42))
    assertEquals(0, s.confirmationFor(57))
  }

  @Test fun liveDacSwitchesChangeStereoBalanceAndReportOnlySettledSettings() {
    for (encoding in listOf(C.ENCODING_PCM_FLOAT, C.ENCODING_PCM_16BIT)) {
      val stream = PlaybackStream().apply { routeId = 42; confirmedRoute = { 42 } }
      val eq = processor(encoding = encoding, stream = stream)
      val floating = encoding == C.ENCODING_PCM_FLOAT
      val input = buffer(480 * if (floating) 8 else 4)
      repeat(480) { i ->
        val mid = 0.16 * sin(2 * PI * 1000 * i / 48000)
        val side = 0.13 * sin(2 * PI * 8000 * i / 48000)
        if (floating) input.putFloat((mid + side).toFloat()).putFloat((mid - side).toFloat())
        else input.putShort(((mid + side) * 32768).toInt().toShort()).putShort(((mid - side) * 32768).toInt().toShort())
      }
      input.flip()
      fun sample(out: ByteBuffer) = if (floating) out.float.toDouble() else out.short / 32768.0
      fun balance(profile: SpatialProfile, intensity: Int = 70): Double {
        val previous = stream.activeSpatial
        settings.value = Effects(spatial = profile, intensity = intensity, crossfeed = Crossfeed.STRONG)
        repeat(4) {
          eq.render(input.duplicate())
          if (it == 0) assertEquals(previous, stream.activeSpatial)
        }
        val out = eq.render(input.duplicate())
        assertEquals(profile, stream.activeSpatial)
        assertEquals(if (profile == SpatialProfile.OFF) 0 else intensity, stream.activeIntensity)
        var midEnergy = 0.0
        var sideEnergy = 0.0
        while (out.hasRemaining()) {
          val l = sample(out)
          val r = sample(out)
          midEnergy += (l + r).pow(2)
          sideEnergy += (l - r).pow(2)
        }
        return 10 * log10(sideEnergy / midEnergy)
      }
      val dry = balance(SpatialProfile.OFF)
      val wide = balance(SpatialProfile.CINEMA_WIDE)
      // Relative level cancels common preamp changes.
      assertTrue(wide > dry + 1.8)
      assertTrue(balance(SpatialProfile.CINEMA_WIDE, 100) > wide + 0.5)
      assertTrue(wide > balance(SpatialProfile.RESONANCE) + 0.7)
      assertTrue(balance(SpatialProfile.WARM_STUDIO) < dry - 1.5)
      balance(SpatialProfile.BINAURAL_HRTF)
      assertEquals(0, stream.layers and DspLayer.CROSS)
      assertEquals(dry, balance(SpatialProfile.OFF), 0.01)
    }
  }

  @Test fun devicePreferencesCopyRestoreAndIgnoreUnknownIds() {
    val values = mutableMapOf<Any, Any?>()
    val editor = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SharedPreferences.Editor::class.java)) { obj, method, args ->
      if (method.name.startsWith("put")) values[args[0]] = args[1]
      obj
    }
    val storage = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SharedPreferences::class.java)) { _, method, args ->
      if (method.name == "edit") editor else values[args[0]] ?: args[1]
    } as SharedPreferences
    val prefs = Prefs(storage)
    prefs.crossfeed = Crossfeed.LIGHT.name
    AudioTools.load(prefs)
    assertEquals(SpatialProfile.OFF, settings.value.spatial)
    assertEquals(Crossfeed.LIGHT, settings.value.crossfeed)
    AudioTools.update(prefs, cinema)
    prefs.rememberOutput("dac", true)
    AudioTools.load(prefs)
    assertEquals(cinema, settings.value)
    AudioTools.update(prefs, binaural.copy(intensity = 23))
    assertFalse(prefs.useOutput("speaker"))
    AudioTools.load(prefs)
    assertEquals(cinema, settings.value)
    assertTrue(prefs.useOutput("dac"))
    AudioTools.load(prefs)
    assertEquals(binaural.copy(intensity = 23), settings.value)
    assertFalse(prefs.isHeadphones("dac"))
    prefs.setHeadphones("dac", true)
    assertTrue(prefs.isHeadphones("dac"))
    assertFalse(prefs.isHeadphones("speaker"))
    assertFalse(prefs.isHeadphones(""))
    prefs.spatial = "old-id"
    prefs.spatialIntensity = -5
    AudioTools.load(prefs)
    assertEquals(SpatialProfile.OFF, settings.value.spatial)
    assertEquals(0, settings.value.intensity)
  }
}
