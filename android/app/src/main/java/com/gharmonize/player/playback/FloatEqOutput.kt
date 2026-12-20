package com.gharmonize.player.playback

import android.content.Context
import android.media.AudioTrack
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
internal class EqOutputProvider(context: Context, private val stream: PlaybackStream,
  private val onTrack: (AudioTrack?) -> Unit, private val mainController: () -> UsbAudio?) :
  ForwardingAudioOutputProvider(AudioTrackAudioOutputProvider.Builder(context).build()) {
  override fun getAudioOutput(config: AudioOutputProvider.OutputConfig): AudioOutput {
    val controller = mainController()
    val state = controller?.state?.value
    val device = state?.device
    if (controller != null && device != null && state.bypass &&
        (state.exclusive == Exclusive.REQUESTED || state.exclusive == Exclusive.ACTIVE)) {
      val direct = ExclusiveOutput.open(device, config) { controller.exclusiveResult(device.id, false, restart = true) }
      controller.exclusiveResult(device.id, direct != null)
      if (direct != null) {
        onTrack(null)
        controller.watchOutput(null)
        return direct
      }
    }
    val output = super.getAudioOutput(config)
    val track = (output as? AudioTrackAudioOutput)?.audioTrack
    onTrack(track)
    controller?.watchOutput(track)
    if (controller == null && track != null) {
      // The helper can be routed differently. Never assume the main route.
      stream.routeId = 0
      stream.headphones = false
      runCatching {
        track.addOnRoutingChangedListener({ routing ->
          val device = runCatching { routing.routedDevice }.getOrNull()
          stream.routeId = device?.id ?: 0
          stream.headphones = headphoneRoute(device?.type)
        }, android.os.Handler(android.os.Looper.getMainLooper()))
      }
    }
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
  private var prefix = 0
  private var processedWet = false

  override fun write(buffer: ByteBuffer, accessUnitCount: Int, presentationTimeUs: Long): Boolean {
    // A nonblocking AudioTrack can accept just part of the buffer. Keep the
    // processed tail and mirror only the bytes actually consumed by the track.
    if (pending != null && processedWet && AudioEq.bypass) {
      // Nothing after the current source position has reached the track.
      pending = null
      eq.flush(AudioProcessor.StreamMetadata.DEFAULT)
    }
    val processed = pending ?: run {
      val start = buffer.position()
      prefix = eq.stagedBytes
      processedWet = !AudioEq.bypass
      eq.queueInput(buffer)
      buffer.position(start)
      eq.output.also { pending = it }
    }
    val before = processed.position()
    val done = !processed.hasRemaining() || super.write(processed, accessUnitCount, presentationTimeUs)
    // Bytes staged on the preceding call were already acknowledged there.
    val accepted = processed.position() - before
    val oldBytes = minOf(accepted, prefix)
    prefix -= oldBytes
    if (done) {
      buffer.position(buffer.limit())
      pending = null
    } else buffer.position(buffer.position() + accepted - oldBytes)
    return done
  }

  override fun flush() {
    pending = null
    eq.flush(AudioProcessor.StreamMetadata.DEFAULT)
    super.flush()
  }
}
