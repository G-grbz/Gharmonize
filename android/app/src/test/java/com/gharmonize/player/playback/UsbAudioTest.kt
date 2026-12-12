package com.gharmonize.player.playback

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioMixerAttributes
import org.junit.Assert.*
import org.junit.Test

class UsbAudioTest {
  @Test fun onlyUsbPlaybackDevicesAreRouted() {
    assertTrue(isUsbOutput(AudioDeviceInfo.TYPE_USB_DEVICE, true))
    assertTrue(isUsbOutput(AudioDeviceInfo.TYPE_USB_HEADSET, true))
    assertFalse(isUsbOutput(AudioDeviceInfo.TYPE_USB_HEADSET, false))
    assertFalse(isUsbOutput(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, true))
    assertFalse(isUsbOutput(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, true))
  }

  @Test fun mixerMustMatchAllOutputFieldsAndBehavior() {
    val perfect = AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT
    val stereo = AudioFormat.CHANNEL_OUT_STEREO
    val format = AudioFormat.ENCODING_PCM_FLOAT
    val pcm = OutputPcm(192000, format, stereo)
    assertTrue(pcm.matchesBitPerfect(perfect, 192000, format, stereo))
    assertFalse(pcm.matchesBitPerfect(AudioMixerAttributes.MIXER_BEHAVIOR_DEFAULT, 192000, format, stereo))
    assertFalse(pcm.matchesBitPerfect(perfect, 96000, format, stereo))
    assertFalse(pcm.matchesBitPerfect(perfect, 192000, AudioFormat.ENCODING_PCM_32BIT, stereo))
    assertFalse(pcm.matchesBitPerfect(perfect, 192000, format, AudioFormat.CHANNEL_OUT_MONO))
  }
  @Test fun referenceDacSeparatesPlaybackFromCaptureAndUsesOnlyItsClock() {
    // Class, interface and endpoint descriptors from the CX31993+MAX97220.
    val descriptors = listOf(
      "090400000001012000",
      "092401000204730000",
      "08240a0903070000",
      "1124020101010009020300000000000000",
      "1224060201030000000c0000000c00000004",
      "0c2403030204040209000000",
      "08240a0a03070000",
      "0c240306010100050a000000",
      "0e24060504030000000c00000006",
      "112402040204030a010100000000000000",
      "090401000001022000",
      "090401010101022000",
      "10240101000101000000020300000000",
      "062402010210",
      "0705010dc00001",
      "090401020101022000",
      "10240101000101000000020300000000",
      "062402010318",
      "0705010d200101",
      "090401030101022000",
      "10240101000101000000020300000000",
      "062402010420",
      "0705010d800101",
      "090402000001022000",
      "090402010101022000",
      "10240106000101000000010100000000",
      "062402010210",
      "0705810d180001",
      "090402020101022000",
      "10240106050101000000010100000000",
      "062402010318",
      "0705810d240001",
    ).joinToString("").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    val rates = listOf(8000, 16000, 32000, 44100, 48000, 96000, 192000, 384000)
    val range = java.nio.ByteBuffer.allocate(2 + rates.size * 12).order(java.nio.ByteOrder.LITTLE_ENDIAN)
    range.putShort(rates.size.toShort())
    for (rate in rates) range.putInt(rate).putInt(rate).putInt(0)
    var queries = 0
    val caps = UsbDescriptors.parse(descriptors) { clock ->
      assertEquals(0x0900, clock)
      queries++
      UsbDescriptors.ranges(range.array())
    }
    assertEquals(1, queries)
    assertEquals(listOf(16, 24, 32), caps.bits)
    assertTrue(caps.floatBits.isEmpty())
    assertEquals(rates, caps.rates)
    assertTrue(UsbDescriptors.ranges(range.array().copyOf(10)).isEmpty())
    assertTrue(UsbDescriptors.parse(byteArrayOf(0, 4)) { error("unexpected query") }.bits.isEmpty())
  }

  @Test fun uac1ReadsDiscretePlaybackRatesWithoutClockRequest() {
    val raw = byteArrayOf(9,4,1,1,1,1,2,0,0, 7,36,1,1,0,1,0,
      14,36,2,1,2,2,16,2, 68,-84,0, -128,-69,0, 7,5,1,1,0,0,1)
    val caps = UsbDescriptors.parse(raw) { error("UAC1 has no clock request") }
    assertEquals(listOf(44100,48000), caps.rates)
    assertEquals(listOf(16), caps.bits)
  }
}
