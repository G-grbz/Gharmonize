package com.gharmonize.player.playback

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioOutput
import androidx.media3.exoplayer.audio.AudioOutputProvider
import java.nio.ByteBuffer

internal object UsbNative {
  val available by lazy { runCatching { System.loadLibrary("gh_usb") }.isSuccess }
  external fun open(device: Int, rate: Int, floating: Boolean): Long
  external fun start(handle: Long): Int
  external fun pause(handle: Long): Int
  external fun flush(handle: Long): Int
  external fun stop(handle: Long): Int
  external fun write(handle: Long, data: ByteBuffer, offset: Int, size: Int): Int
  external fun readFrames(handle: Long): Long
  external fun capacity(handle: Long): Int
  external fun close(handle: Long)
}

internal fun exclusivePcm(pcm: OutputPcm, rates: IntArray, encodings: IntArray) =
  pcm.mask == AudioFormat.CHANNEL_OUT_STEREO &&
    (pcm.encoding == AudioFormat.ENCODING_PCM_16BIT || pcm.encoding == AudioFormat.ENCODING_PCM_FLOAT) &&
    (rates.isEmpty() || pcm.rate in rates) && (encodings.isEmpty() || pcm.encoding in encodings)

@OptIn(UnstableApi::class)
internal class ExclusiveOutput private constructor(
  private var handle: Long, private val pcm: OutputPcm, private val deviceId: Int,
  private val onFailure: () -> Unit,
) : AudioOutput {
  companion object {
    fun open(device: AudioDeviceInfo, config: AudioOutputProvider.OutputConfig, onFailure: () -> Unit): ExclusiveOutput? {
      val pcm = OutputPcm(config.sampleRate, config.encoding, config.channelMask)
      if (config.isOffload || config.isTunneling || !exclusivePcm(pcm, device.sampleRates, device.encodings) ||
        !UsbNative.available) return null
      val handle = UsbNative.open(device.id, pcm.rate, pcm.encoding == C.ENCODING_PCM_FLOAT)
      return if (handle == 0L) null else ExclusiveOutput(handle, pcm, device.id, onFailure)
    }
  }

  private var listener: AudioOutput.Listener? = null
  private var base = UsbNative.readFrames(handle).coerceAtLeast(0)
  private val capacity = UsbNative.capacity(handle).toLong()
  private var written = 0L
  private var advancing = false
  private var failed = false
  private var volume = 1f

  private fun checkResult(result: Int) {
    if (result < 0 && !failed) {
      failed = true
      onFailure()
    }
  }

  override fun write(buffer: ByteBuffer, accessUnitCount: Int, presentationTimeUs: Long): Boolean {
    // Return to AudioTrack when ducking is necessary. Never ignore focus loss
    // or change PCM values on the exclusive route.
    if (volume != 1f) checkResult(-1)
    if (failed || handle == 0L) return false
    val bytes = UsbNative.write(handle, buffer, buffer.position(), buffer.remaining())
    checkResult(bytes)
    if (bytes < 0) return false
    buffer.position(buffer.position() + bytes)
    written += bytes / if (pcm.encoding == C.ENCODING_PCM_FLOAT) 8 else 4
    return !buffer.hasRemaining()
  }

  override fun getPositionUs(): Long {
    if (handle == 0L) return 0
    val frames = UsbNative.readFrames(handle)
    if (frames < 0) checkResult(-1)
    val played = (frames - base).coerceIn(0, written)
    if (!advancing && played > 0) {
      advancing = true
      listener?.onPositionAdvancing(System.currentTimeMillis())
    }
    return (played * 1_000_000 + pcm.rate - 1) / pcm.rate
  }

  override fun play() { if (handle != 0L) checkResult(UsbNative.start(handle)) }
  override fun pause() { if (handle != 0L) checkResult(UsbNative.pause(handle)) }
  override fun stop() { if (handle != 0L) checkResult(UsbNative.stop(handle)) }
  override fun flush() {
    if (handle == 0L) return
    checkResult(UsbNative.flush(handle))
    base = UsbNative.readFrames(handle).coerceAtLeast(0)
    written = 0
    advancing = false
  }
  override fun release() {
    if (handle == 0L) return
    UsbNative.close(handle)
    handle = 0
    listener?.onReleased()
    listener = null
  }

  override fun addListener(listener: AudioOutput.Listener) { this.listener = listener }
  override fun removeListener(listener: AudioOutput.Listener) { if (this.listener === listener) this.listener = null }
  override fun setPreferredDevice(device: AudioDeviceInfo?) { if (device?.id != deviceId) checkResult(-1) }
  override fun setVolume(volume: Float) { this.volume = volume }
  override fun getSampleRate() = pcm.rate
  override fun getBufferSizeInFrames() = capacity
  override fun getAudioSessionId() = C.AUDIO_SESSION_ID_UNSET
  override fun isOffloadedPlayback() = false
  override fun getPlaybackParameters() = PlaybackParameters.DEFAULT
  override fun isStalled() = false
  override fun setPlaybackParameters(playbackParameters: PlaybackParameters) = Unit
  override fun setOffloadDelayPadding(delayInFrames: Int, paddingInFrames: Int) = Unit
  override fun setOffloadEndOfStream() = Unit
  override fun attachAuxEffect(effectId: Int) = Unit
  override fun setAuxEffectSendLevel(level: Float) = Unit
}
