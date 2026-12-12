package com.gharmonize.player.playback

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioOutput
import androidx.media3.exoplayer.audio.AudioOutputProvider
import androidx.media3.exoplayer.audio.AudioTrackAudioOutput
import androidx.media3.exoplayer.audio.AudioTrackAudioOutputProvider
import androidx.media3.exoplayer.audio.ForwardingAudioOutput
import androidx.media3.exoplayer.audio.ForwardingAudioOutputProvider
import java.nio.ByteBuffer

// DefaultAudioSink skips its custom processor chain on the float path.
// Only wrap FLOAT here. The regular chain already processes 16-bit PCM.
@OptIn(UnstableApi::class)
internal class EqOutputProvider(context: Context, private val stream: PlaybackStream, private val controller: UsbAudio?) :
  ForwardingAudioOutputProvider(AudioTrackAudioOutputProvider.Builder(context).build()) {
  override fun getAudioOutput(config: AudioOutputProvider.OutputConfig): AudioOutput {
    val state = controller?.state?.value
    val device = state?.device
    if (controller != null && device != null && state.bypass &&
        (state.exclusive == Exclusive.REQUESTED || state.exclusive == Exclusive.ACTIVE)) {
      val direct = ExclusiveOutput.open(device, config) { controller.exclusiveResult(device.id, false, restart = true) }
      controller.exclusiveResult(device.id, direct != null)
      if (direct != null) {
        controller.watchOutput(null)
        return direct
      }
    }
    val output = super.getAudioOutput(config)
    controller?.watchOutput((output as? AudioTrackAudioOutput)?.audioTrack)
    if (config.encoding != C.ENCODING_PCM_FLOAT || config.isOffload || config.isTunneling) return output
    return FloatEqOutput(output, config.sampleRate, Integer.bitCount(config.channelMask), stream)
  }
}

@OptIn(UnstableApi::class)
internal class FloatEqOutput(output: AudioOutput, rate: Int, channels: Int, stream: PlaybackStream = PlaybackStream()) : ForwardingAudioOutput(output) {
  private val eq = EqualizerProcessor(stream).apply {
    configure(AudioProcessor.AudioFormat(rate, channels, C.ENCODING_PCM_FLOAT))
    flush(AudioProcessor.StreamMetadata.DEFAULT)
  }
  private var pending: ByteBuffer? = null

  override fun write(buffer: ByteBuffer, accessUnitCount: Int, presentationTimeUs: Long): Boolean {
    // A nonblocking AudioTrack can accept just part of the buffer. Keep the
    // processed tail and mirror only the bytes actually consumed by the track.
    val processed = pending ?: run {
      val start = buffer.position()
      eq.queueInput(buffer)
      buffer.position(start)
      eq.output.also { pending = it }
    }
    val before = processed.position()
    val done = super.write(processed, accessUnitCount, presentationTimeUs)
    buffer.position(buffer.position() + processed.position() - before)
    if (done) pending = null
    return done
  }

  override fun flush() {
    pending = null
    eq.flush(AudioProcessor.StreamMetadata.DEFAULT)
    super.flush()
  }
}
