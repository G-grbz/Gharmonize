package com.gharmonize.player.playback

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.Metadata
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.metadata.id3.TextInformationFrame
import androidx.media3.extractor.metadata.vorbis.VorbisComment
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.*
import org.junit.Test

@UnstableApi
class AudioToolsTest {
  private val manual = HeadphoneProfile("Test", "User", -4.0, listOf(
    EqFilter(FilterType.PK, 1000.0, 6.0, 1.2), EqFilter(FilterType.HSC, 6000.0, -2.0, 1.0),
  ))

  @Test fun profileDocumentsRoundTripAndRejectMalformedInput() {
    for (csv in listOf(true, false)) {
      val s = ProfileFile.write(manual, csv)
      val decoded = ProfileFile.read("\uFEFF" + s.replace("\n", "\r\n"))
      assertEquals(manual.preampDb, decoded.preampDb, 0.0)
      assertEquals(manual.filters, decoded.filters)
      for (bad in listOf(s.replace("1000.0", "NaN"), s.replace("1000.0", "-10"),
        s.replace("HSC", "BAD"), s.repeat(999), s.replace("-4.0", "Infinity"))) {
        assertThrows(IllegalArgumentException::class.java) { ProfileFile.read(bad) }
      }
    }
  }

  @Test fun replayGainParsesId3VorbisAndClampsPeaks() {
    val format = Format.Builder().setSampleMimeType("audio/flac").setSampleRate(96000).setAverageBitrate(960000)
      .setMetadata(Metadata(VorbisComment("replaygain_track_gain", "+8.0 dB"),
        VorbisComment("REPLAYGAIN_TRACK_PEAK", "0.8"),
        TextInformationFrame("TXXX", "REPLAYGAIN_ALBUM_GAIN", listOf("-5.25 dB")))).build()
    val info = StreamInfo.from(format)
    assertEquals("flac", info.codec)
    assertEquals(96000, info.rate)
    assertEquals(960000, info.bitrate)
    assertFalse(info.peakOnly)
    assertEquals(1.9382, info.tags.gain(ReplayMode.TRACK)!!, 0.0001)
    assertEquals(-5.25, info.tags.gain(ReplayMode.ALBUM)!!, 0.0)
    assertNull(info.tags.gain(ReplayMode.OFF))
    assertNull(ReplayTags().tag("REPLAYGAIN_TRACK_GAIN", "NaN").gain(ReplayMode.TRACK))
    assertEquals(-3.0, ReplayTags(track = -3.0).gain(ReplayMode.ALBUM)!!, 0.0)
  }

  @Test fun curveContainsAllThreeEqualizersAndPreamps() {
    val p = AudioEq.Params(true, FloatArray(10).apply { this[5] = 3f }, false, -1f)
    val pk = HeadphoneProfile("Test", "lab", -2.0, manual.filters.take(1))
    val graph = EqualizerProcessor.curve(48000, p, pk, Effects(parametric = pk))
    assertEquals(10.0, graph.max().toDouble(), 0.08)
    assertEquals(-5.0, graph.first().toDouble(), 0.05)
    val lowRate = EqualizerProcessor.curve(8000, p, pk, Effects(parametric = manual))
    assertTrue(lowRate.all { it.isFinite() })
  }

  @Test fun outputKeysAndExclusiveEligibility() {
    val usb = AudioDeviceInfo.TYPE_USB_DEVICE
    assertEquals(outputIdentity(usb, "DAC", "1"), outputIdentity(usb, "DAC", "2"))
    val bt = AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
    assertNotEquals(outputIdentity(bt, "Car", "1"), outputIdentity(bt, "Car", "2"))
    val pcm = OutputPcm(384000, C.ENCODING_PCM_16BIT, AudioFormat.CHANNEL_OUT_STEREO)
    val rates = intArrayOf(44100, 48000, 384000)
    val formats = intArrayOf(AudioFormat.ENCODING_PCM_16BIT, AudioFormat.ENCODING_PCM_24BIT_PACKED)
    assertTrue(exclusivePcm(pcm, rates, formats))
    assertFalse(exclusivePcm(pcm.copy(rate = 352800), rates, formats))
    assertFalse(exclusivePcm(pcm.copy(mask = AudioFormat.CHANNEL_OUT_MONO), rates, formats))
    assertFalse(exclusivePcm(pcm.copy(encoding = C.ENCODING_PCM_FLOAT), rates, formats))
    assertFalse(exclusivePcm(pcm.copy(encoding = AudioFormat.ENCODING_PCM_24BIT_PACKED), rates, formats))
  }

  @Test fun limiterMeterIsOptInAndTracksOnlyTheCurrentWindow() {
    val stream = PlaybackStream()
    stream.meter(24000, 96000, 0.1)
    assertEquals(1.0, stream.reduction, 0.0)
    stream.metering = true
    stream.meter(12000, 96000, 0.5)
    stream.meter(12000, 96000, 0.8)
    assertEquals(0.5, stream.reduction, 0.0)
    stream.meter(24000, 96000, 1.0)
    assertEquals(1.0, stream.reduction, 0.0)
  }

  @Test fun stereoOnlyCrossfeedAndPerPlayerGainRespectBypass() {
    @Suppress("UNCHECKED_CAST")
    val settings = AudioTools::class.java.getDeclaredField("active").run {
      isAccessible = true
      get(AudioTools) as MutableStateFlow<Effects>
    }
    val field = AudioEq::class.java.getDeclaredField("params").apply { isAccessible = true }
    val original = AudioEq.params
    val old = settings.value
    val bypass = AudioEq.bypass
    try {
      field.set(AudioEq, AudioEq.Params(false, FloatArray(10), true, 0f))
      settings.value = Effects(replay = ReplayMode.TRACK, crossfeed = Crossfeed.MEDIUM)
      fun run(channels: Int, db: Double, dry: Boolean = false): ByteBuffer {
        AudioEq.bypass = dry
        val stream = PlaybackStream().apply { info = StreamInfo(tags = ReplayTags(track = db)) }
        val eq = EqualizerProcessor(stream)
        eq.configure(AudioProcessor.AudioFormat(48000, channels, C.ENCODING_PCM_FLOAT))
        eq.flush(AudioProcessor.StreamMetadata.DEFAULT)
        val input = ByteBuffer.allocateDirect(400 * channels).order(ByteOrder.nativeOrder())
        repeat(100) {
          input.putFloat(0.5f)
          if (channels == 2) input.putFloat(0f)
        }
        input.flip()
        eq.queueInput(input)
        return eq.output
      }
      assertEquals(0.5f, run(1, 0.0).float, 0f)
      val wet = run(2, 0.0)
      // The first frame has no previous low-frequency difference.
      assertEquals(0.5f, wet.float, 0.0001f)
      assertEquals(0.39f, wet.getFloat(792), 0.0001f)
      assertEquals(0.11f, wet.getFloat(796), 0.001f)
      assertEquals(0.19546f, run(2, -6.0).getFloat(792), 0.0001f)
      settings.value = Effects(replay = ReplayMode.TRACK, crossfeed = Crossfeed.STRONG)
      field.set(AudioEq, AudioEq.Params(true, AudioEq.PRESETS.first { it.first == "treble_reduce" }.second, true, 0f))
      for (encoding in listOf(C.ENCODING_PCM_16BIT, C.ENCODING_PCM_FLOAT)) {
        val bytes = if (encoding == C.ENCODING_PCM_FLOAT) 4 else 2
        fun processor() = EqualizerProcessor().apply {
          configure(AudioProcessor.AudioFormat(48000, 2, encoding))
          flush(AudioProcessor.StreamMetadata.DEFAULT)
        }
        val sizes = listOf(2304, 2304, 512, 33, 1, 2, 2304, 16, 4)
        val joined = ByteBuffer.allocateDirect(sizes.sum() * bytes).order(ByteOrder.nativeOrder())
        repeat(sizes.sum()) { i ->
          val x = (i % 70 - 35) * 0.01f
          if (bytes == 4) joined.putFloat(x) else joined.putShort((x * 32000).toInt().toShort())
        }
        joined.flip()
        val reference = processor().run { queueInput(joined); output }
        joined.rewind()
        val eq = processor()
        for (size in sizes) {
          joined.limit(joined.position() + size * bytes)
          eq.queueInput(joined)
          assertFalse(joined.hasRemaining())
          val actual = eq.output
          assertEquals(size * bytes, actual.remaining())
          while (actual.hasRemaining()) assertEquals(reference.get(), actual.get())
        }
        assertFalse(reference.hasRemaining())
        eq.queueEndOfStream()
        assertTrue(eq.isEnded)
      }
      val dry = run(2, -6.0, true)
      assertEquals(0.5f, dry.float, 0f)
      assertEquals(0f, dry.getFloat(796), 0f)
    } finally {
      settings.value = old
      field.set(AudioEq, original)
      AudioEq.bypass = bypass
    }
  }

  @Test fun peqToggleAndStrongCrossfeedResponse() {
    val flat = AudioEq.Params(false, FloatArray(10), true, 0f)
    val effects = Effects(parametric = manual, crossfeed = Crossfeed.STRONG, peqEnabled = false)
    val dry = EqualizerProcessor.curve(48000, flat, null, effects)
    assertTrue(dry.all { it == 0f })
    assertSame(manual, effects.copy(peqEnabled = true).activePeq)
    val wet = EqualizerProcessor.curve(48000, flat, null, effects, includeCrossfeed = true)
    assertEquals(-3.35f, wet.first(), 0.02f)
    assertEquals(0f, wet.last(), 0.15f)
    assertFalse(dry.contentEquals(EqualizerProcessor.curve(48000, flat, null, effects.copy(peqEnabled = true))))
  }
}
