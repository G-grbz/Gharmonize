package com.gharmonize.player.playback

import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.gharmonize.player.App
import com.gharmonize.player.data.Api
import com.gharmonize.player.data.CastDevice
import com.gharmonize.player.data.CastState
import com.gharmonize.player.data.OnlineItem
import com.gharmonize.player.data.Track
import com.google.common.util.concurrent.MoreExecutors
import kotlinx.coroutines.CoroutineScope

/** UI-side handle on the playback service (Compose-observable state). */
class PlayerController(private val context: Context) {
  private var controller: MediaController? = null

  var current by mutableStateOf<MediaItem?>(null); private set
  var isPlaying by mutableStateOf(false); private set
  var showPause by mutableStateOf(false); private set
  var buffering by mutableStateOf(false); private set
  var shuffle by mutableStateOf(false); private set
  var repeatMode by mutableIntStateOf(Player.REPEAT_MODE_OFF); private set
  var queue by mutableStateOf<List<MediaItem>>(emptyList()); private set
  var index by mutableIntStateOf(0); private set
  /** The playback service is connected (play / queue calls work). */
  var connected by mutableStateOf(false); private set

  private var remote by mutableStateOf<CastRemote?>(null)
  /** The speaker or TV that plays the queue instead of this phone. */
  val cast: CastDevice? get() = remote?.device
  val castVolume: Float get() = remote?.volume ?: 0f
  fun setCastVolume(value: Float) { remote?.changeVolume(value) }
  /** Told when playing elsewhere ended by itself or a command failed. */
  var onCastEnded: (CastDevice, lost: Boolean) -> Unit = { _, _ -> }
  var onCastError: (Throwable) -> Unit = {}
  var visible = true
    set(value) { field = value; remote?.visible = value }

  val position: Long get() = remote?.positionMs ?: controller?.currentPosition ?: 0
  val duration: Long get() = (if (remote != null) remote?.state?.duration?.times(1000)?.toLong() else controller?.duration)?.takeIf { it > 0 }
    ?: ((current?.mediaMetadata?.extras?.getDouble("duration") ?: 0.0) * 1000).toLong()

  fun connect() {
    if (controller != null) return
    val token = SessionToken(context, ComponentName(context, PlaybackService::class.java))
    val future = MediaController.Builder(context, token).buildAsync()
    future.addListener({
      val c = runCatching { future.get() }.getOrNull() ?: return@addListener
      controller = c
      connected = true
      c.addListener(object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
          // Volume changes arrive every 50 ms in a fade. Do not rebuild
          // the playlist for each tick.
          if (events.size() == 1 && events.contains(Player.EVENT_VOLUME_CHANGED)) return
          sync(events.containsAny(Player.EVENT_TIMELINE_CHANGED, Player.EVENT_MEDIA_METADATA_CHANGED))
        }
      })
      sync()
    }, MoreExecutors.directExecutor())
  }

  fun release() {
    remote?.close()
    remote = null
    controller?.release()
    controller = null
    connected = false
  }

  private fun sync(updateQueue: Boolean = true) {
    remote?.let { r ->
      queue = r.items
      index = r.state.index
      current = r.items.getOrNull(r.state.index)
      isPlaying = r.state.playback == "playing"
      showPause = r.playing
      buffering = r.state.playback == "loading"
      repeatMode = r.repeatMode
      return
    }
    val c = controller ?: return
    current = c.currentMediaItem
    isPlaying = c.isPlaying
    showPause = c.shouldShowPause()
    buffering = c.playbackState == Player.STATE_BUFFERING
    shuffle = c.shuffleModeEnabled
    repeatMode = c.repeatMode
    index = c.currentMediaItemIndex
    if (updateQueue) queue = (0 until c.mediaItemCount).map { c.getMediaItemAt(it) }
  }

  // ---- playing on a speaker or TV -------------------------------------------------------

  private fun attach(api: Api, scope: CoroutineScope, state: CastState, items: List<MediaItem>) {
    remote?.close()
    controller?.pause()
    shuffle = false
    remote = CastRemote(api, scope, state, items, autoplay = { App.instance.prefs.autoplay }, onChange = { sync() }, onError = { onCastError(it) }, onEnded = { lost ->
      val device = state.device
      detach((position / 1000.0))
      onCastEnded(device, lost)
    }).also { it.visible = visible }
    sync()
  }

  /** The queue comes back to the phone, paused at [seconds]. */
  private fun detach(seconds: Double) {
    val r = remote ?: return
    r.close()
    remote = null
    val c = controller ?: return
    if (r.items.isNotEmpty()) {
      c.setMediaItems(r.items, r.state.index.coerceIn(0, r.items.lastIndex), (seconds * 1000).toLong())
      c.repeatMode = r.repeatMode
    }
    sync()
  }

  suspend fun castTo(api: Api, scope: CoroutineScope, device: CastDevice) {
    val songs = queue.filter { CastRemote.trackId(it) > 0 }.take(500)
    val now = current
    val at = songs.indexOfFirst { it === now }.takeIf { it >= 0 } ?: songs.indexOfFirst { it.mediaId == now?.mediaId }
    val seconds = if (at >= 0) position / 1000.0 else 0.0
    if (remote == null) controller?.pause()
    val repeat = when (repeatMode) { Player.REPEAT_MODE_ONE -> "one"; Player.REPEAT_MODE_ALL -> "all"; else -> "off" }
    val before = remote?.also { it.held = true }
    try {
      val state = api.castStart(device, songs.map(CastRemote::trackId), at.coerceAtLeast(0), seconds, repeat) ?: return
      attach(api, scope, state, songs)
    } finally {
      before?.held = false
    }
  }

  suspend fun castHere() {
    val r = remote ?: return
    val playing = r.playing
    val here = position / 1000.0
    val seconds = runCatching { App.instance.api.castStop() }.getOrNull() ?: here
    detach(seconds)
    if (playing) controller?.let { it.prepare(); it.play() }
  }

  /** After opening the app: the device may still be playing. */
  suspend fun resumeCast(api: Api, scope: CoroutineScope) {
    if (remote != null || controller?.isPlaying == true) return
    val (state, _, tracks) = runCatching { api.castState(tracks = true) }.getOrNull() ?: return
    if (state == null || remote != null) return
    val byId = tracks.associateBy { it.id }
    val items = state.trackIds.map { id -> trackItem(byId[id] ?: return) }
    attach(api, scope, state, items)
  }

  // ---- commands -----------------------------------------------------------------------

  fun play(tracks: List<Track>, start: Int = 0, shuffle: Boolean = false, downloadsOnly: Boolean = false) {
    if (tracks.isEmpty()) return
    remote?.let { r ->
      val first = if (shuffle) tracks.indices.random() else start.coerceIn(0, tracks.lastIndex)
      val items = tracks.map { trackItem(it) }
      if (shuffle) r.setQueue(listOf(items[first]) + (items - items[first]).shuffled(), 0, restart = true) else r.setQueue(items.take(500), first.coerceAtMost(499), restart = true)
      return
    }
    val c = controller ?: return
    c.shuffleModeEnabled = shuffle
    c.setMediaItems(tracks.map { trackItem(it, downloadsOnly = downloadsOnly) }, if (shuffle) (tracks.indices).random() else start.coerceIn(0, tracks.lastIndex), 0)
    c.prepare()
    c.play()
  }

  /** Owned online items play from the library, others as 30 s previews. */
  fun playOnline(items: List<OnlineItem>, start: Int): Boolean {
    val c = controller ?: return false
    val playable = items.mapIndexedNotNull { i, it -> onlineItem(it)?.let { m -> i to m } }
    val pos = playable.indexOfFirst { it.first == start }
    if (pos < 0) return false
    remote?.let { r ->
      // Previews cannot be played there, only songs of the library.
      val own = playable.map { it.second }.filter { CastRemote.trackId(it) > 0 }
      val at = own.indexOf(playable[pos].second)
      if (at < 0) return false
      r.setQueue(own.take(500), at.coerceAtMost(499), restart = true)
      return true
    }
    c.setMediaItems(playable.map { it.second }, pos, 0)
    c.prepare()
    c.play()
    return true
  }

  fun playNext(track: Track) {
    remote?.let { r -> r.setQueue(r.items.toMutableList().apply { add((index + 1).coerceAtMost(size), trackItem(track)) }, index); return }
    val c = controller ?: return
    if (c.mediaItemCount == 0) return play(listOf(track))
    c.addMediaItem(c.currentMediaItemIndex + 1, trackItem(track))
  }

  fun addToQueue(track: Track) {
    remote?.let { r -> r.setQueue(r.items + trackItem(track), index); return }
    val c = controller ?: return
    if (c.mediaItemCount == 0) return play(listOf(track))
    c.addMediaItem(trackItem(track))
  }

  private fun Player.shouldShowPause() = isPlaying || (playWhenReady &&
    playbackState == Player.STATE_BUFFERING && playbackSuppressionReason == Player.PLAYBACK_SUPPRESSION_REASON_NONE)

  fun toggle() { remote?.let { it.toggle(); return }; controller?.let { if (it.shouldShowPause()) it.pause() else { if (it.playbackState == Player.STATE_IDLE) it.prepare(); it.play() } } }
  fun next() { remote?.let { it.jumpTo(if (index < it.items.lastIndex) index + 1 else if (repeatMode == Player.REPEAT_MODE_ALL) 0 else -1); return }; if (!PlaybackService.continueQueue()) controller?.seekToNextMediaItem() }
  fun previous() { remote?.let { if (position > 3000 || index == 0) it.seekTo(0) else it.jumpTo(index - 1); return }; controller?.seekToPrevious() }
  fun seekTo(ms: Long) { remote?.let { it.seekTo(ms); return }; controller?.seekTo(ms) }
  fun jumpTo(i: Int) { remote?.let { it.jumpTo(i); return }; controller?.let { it.seekTo(i, 0); it.play() } }
  fun clearUpcoming() { remote?.let { it.setQueue(it.items.take(index + 1), index); return }; controller?.let { if (it.currentMediaItemIndex + 1 < it.mediaItemCount) it.removeMediaItems(it.currentMediaItemIndex + 1, it.mediaItemCount) } }
  fun move(from: Int, to: Int) {
    remote?.let { r ->
      if (from !in r.items.indices || to !in r.items.indices) return
      // By position, as one song can be in the queue twice.
      val order = r.items.indices.toMutableList().apply { add(to, removeAt(from)) }
      r.setQueue(order.map(r.items::get), order.indexOf(index))
      return
    }
    moveHere(from, to)
  }
  private fun moveHere(from: Int, to: Int) { controller?.let { if (from in 0 until it.mediaItemCount && to in 0 until it.mediaItemCount) it.moveMediaItem(from, to) } }
  fun removeAt(i: Int) { remote?.let { if (i != index && i in it.items.indices) it.setQueue(it.items.filterIndexed { n, _ -> n != i }, if (i < index) index - 1 else index); return }; controller?.removeMediaItem(i) }
  fun toggleShuffle() {
    remote?.let { r ->
      shuffle = !shuffle
      if (shuffle) r.setQueue(r.items.take(index + 1) + r.items.drop(index + 1).shuffled(), index)
      return
    }
    shuffleHere()
  }
  private fun shuffleHere() { controller?.let { it.shuffleModeEnabled = !it.shuffleModeEnabled } }
  fun cycleRepeat() {
    remote?.let { it.changeRepeat(when (it.state.repeat) { "off" -> "all"; "all" -> "one"; else -> "off" }); return }
    controller?.let {
      it.repeatMode = when (it.repeatMode) {
        Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
        Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
        else -> Player.REPEAT_MODE_OFF
      }
    }
  }

  /** Marks the current item as liked in the session metadata (UI refresh). */
  fun updateFavorite(trackId: Long, value: Boolean) {
    val c = controller ?: return
    for (i in 0 until c.mediaItemCount) {
      val item = c.getMediaItemAt(i)
      if (item.mediaId == "t:$trackId") {
        val extras = Bundle(item.mediaMetadata.extras ?: Bundle()).apply { putBoolean("favorite", value) }
        c.replaceMediaItem(i, item.buildUpon().setMediaMetadata(item.mediaMetadata.buildUpon().setExtras(extras).build()).build())
      }
    }
  }

  companion object {
    fun trackItem(t: Track, auto: Boolean = false, downloadsOnly: Boolean = false): MediaItem = MediaItem.Builder()
      .setMediaId("t:${t.id}")
      .setUri(App.streamUri(t.id))
      .setMediaMetadata(
        MediaMetadata.Builder()
          .setTitle(t.title)
          .setArtist(t.artist)
          .setAlbumTitle(t.album)
          .setGenre(t.genre)
          .setRecordingYear(t.year)
          .setArtworkUri(App.artworkUri(
            if (Offline.isOnPhone(t.id)) "track/${t.id}" else t.artwork ?: t.albumId?.let { "album/$it" } ?: "track/${t.id}",
            512,
          ))
          .setIsPlayable(true)
          .setIsBrowsable(false)
          .setExtras(Bundle().apply {
            putLong("trackId", t.id)
            putLong("albumId", t.albumId ?: 0)
            putLong("artistId", t.artistId ?: 0)
            putBoolean("favorite", t.favorite)
            putDouble("duration", t.duration)
            if (auto) putBoolean("auto", true)
            if (downloadsOnly) putBoolean("downloadsOnly", true)
          })
          .build(),
      )
      .build()

    fun onlineItem(o: OnlineItem, auto: Boolean = false): MediaItem? {
      val owned = o.libraryTrackId
      if (owned != null) {
        return trackItem(o.libraryTrack ?: Track(owned, o.title, o.artist, null, o.album, null, null, 0.0, "track/$owned", false, false, null, null, null), auto = auto)
      }
      val preview = o.previewUrl ?: return null
      // Deezer links expire within minutes; ghp://preview/… fetches a fresh one when loading.
      val uri = if (o.provider == "deezer" && o.id.matches(Regex("\\d{1,20}"))) App.previewUri("deezer", o.id) else android.net.Uri.parse(preview)
      return MediaItem.Builder()
        .setMediaId("p:$uri")
        .setUri(uri)
        .setMediaMetadata(
          MediaMetadata.Builder()
            .setTitle(o.title)
            .setArtist(o.artist)
            .setAlbumTitle(o.album)
            .setGenre(o.raw.optString("genre").takeIf { it.isNotBlank() })
            .setArtworkUri(o.artworkUrl?.let(android.net.Uri::parse))
            .setIsPlayable(true)
            .setIsBrowsable(false)
            .setExtras(Bundle().apply {
              putBoolean("preview", true)
              putDouble("duration", 30.0)
              // The online song itself, so the player can offer to download it.
              putString("online", o.raw.toString())
              if (auto) putBoolean("auto", true)
            })
            .build(),
        )
        .build()
    }
  }
}
