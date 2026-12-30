package com.gharmonize.player.playback

import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import com.gharmonize.player.data.Api
import com.gharmonize.player.data.ApiException
import com.gharmonize.player.data.CastAnswer
import com.gharmonize.player.data.CastDevice
import com.gharmonize.player.data.CastState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The queue plays on a speaker or TV: the server drives it, the phone is the
 * remote control. [items] is the queue of that device.
 */
class CastRemote(
  private val api: Api,
  private val scope: CoroutineScope,
  first: CastState,
  var items: List<MediaItem>,
  private val autoplay: () -> Boolean,
  private val onChange: () -> Unit,
  private val onError: (Throwable) -> Unit,
  private val onEnded: (lost: Boolean) -> Unit,
) {
  var state by mutableStateOf(first); private set
  var volume by mutableFloatStateOf(first.volume ?: 0.5f); private set
  val device: CastDevice = first.device
  private var readAt = SystemClock.elapsedRealtime()
  private var commands = 0
  private var closed = false
  private var volumeJob: Job? = null
  private var continuedFor: String? = null
  private val poller: Job = scope.launch {
    while (true) {
      delay(1500)
      if (visible) poll()
    }
  }

  /** Nothing is asked while the app is not on the screen. */
  var visible = true
    set(value) {
      val back = value && !field
      field = value
      if (back) scope.launch { poll() }
    }

  /** Another device is taking over: answers about this one are ignored. */
  var held = false

  val playing get() = state.playback == "playing" || state.playback == "loading"
  val positionMs: Long get() {
    val moved = if (state.playback == "playing") SystemClock.elapsedRealtime() - readAt else 0
    val at = (state.position * 1000).toLong() + moved
    return if (state.duration > 0) at.coerceAtMost((state.duration * 1000).toLong()) else at
  }
  val repeatMode get() = when (state.repeat) { "one" -> Player.REPEAT_MODE_ONE; "all" -> Player.REPEAT_MODE_ALL; else -> Player.REPEAT_MODE_OFF }

  private suspend fun poll() {
    val mine = commands
    val next = runCatching { api.castState() }.getOrNull() ?: return
    // An answer from before a newer command would jump back.
    if (mine == commands) apply(next)
  }

  private fun apply(answer: CastAnswer) {
    if (closed || held) return
    val next = answer.state ?: run { close(); onEnded(answer.lost); return }
    state = next
    readAt = SystemClock.elapsedRealtime()
    if (volumeJob?.isActive != true) next.volume?.let { volume = it }
    onChange()
    keepPlaying()
  }

  private fun guess(next: CastState) {
    state = next
    readAt = SystemClock.elapsedRealtime()
    onChange()
  }

  private fun send(action: String, vararg values: Pair<String, Any>) {
    val mine = ++commands
    scope.launch {
      try {
        val next = api.castCommand(action, *values)
        if (mine == commands) apply(next)
      } catch (e: Exception) {
        if (closed) return@launch
        if (e is ApiException && e.code == "CAST_ENDED") { close(); onEnded(false); return@launch }
        if (mine == commands) { onError(e); poll() }
      }
    }
  }

  fun toggle() {
    val pos = positionMs / 1000.0
    if (playing) { guess(state.copy(playback = "paused", position = pos)); send("pause") }
    else { guess(state.copy(playback = "playing", position = pos)); send("play") }
  }

  fun seekTo(ms: Long) { guess(state.copy(position = ms / 1000.0)); send("seek", "position" to ms / 1000.0) }

  fun changeVolume(value: Float) {
    volume = value.coerceIn(0f, 1f)
    volumeJob?.cancel()
    volumeJob = scope.launch { delay(150); send("volume", "volume" to volume.toDouble()) }
  }

  fun changeRepeat(value: String) { guess(state.copy(repeat = value)); send("repeat", "repeat" to value) }

  fun jumpTo(index: Int) { if (index in items.indices) setQueue(items, index, restart = true) }

  /** The changed queue; the current song plays on unless [restart]. */
  fun setQueue(next: List<MediaItem>, index: Int, restart: Boolean = false) {
    items = next
    guess(if (restart) state.copy(index = index, position = 0.0, playback = "loading", duration = 0.0) else state.copy(index = index))
    send("queue", "trackIds" to next.map(::trackId), "index" to index, "restart" to restart)
  }

  // Similar songs follow the last one, as on the phone.
  private fun keepPlaying() {
    val current = items.getOrNull(state.index) ?: return
    if (!autoplay() || state.repeat != "off" || state.index < items.lastIndex || continuedFor == current.mediaId) return
    continuedFor = current.mediaId
    scope.launch {
      val more = runCatching { autoplayItems(api, current, items) }.getOrDefault(emptyList()).filter { trackId(it) > 0 }
      if (!closed && more.isNotEmpty() && items.getOrNull(state.index)?.mediaId == current.mediaId) setQueue(items + more, state.index)
    }
  }

  fun close() {
    closed = true
    volumeJob?.cancel()
    poller.cancel()
  }

  companion object {
    fun trackId(item: MediaItem): Long = item.mediaId.removePrefix("t:").toLongOrNull() ?: 0
  }
}
