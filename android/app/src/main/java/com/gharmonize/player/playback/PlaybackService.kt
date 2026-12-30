package com.gharmonize.player.playback

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaLibraryService.MediaLibrarySession
import com.gharmonize.player.App
import com.gharmonize.player.ui.MainActivity
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.IOException
import java.util.concurrent.Executors

/** Background playback with media notification, lock screen and headset keys. */
@OptIn(UnstableApi::class)
class PlaybackService : MediaLibraryService() {
  private var session: MediaLibrarySession? = null
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  // Play history: time actually spent playing the current item.
  private var playedMs = 0L
  private var playingSince = 0L
  private var currentId: String? = null
  private var retries = 0
  private var lastRetryAt = 0L
  private var autoplayJob: Job? = null
  private var autoplayRevision = 0L
  private var autoplayAttempted = false
  private var autoplayAttemptedAtEnd = false
  /** "Next" was pressed on the last song: go on as soon as songs arrive. */
  private var skipWhenContinued = false
  // The queue and position are kept on the phone (QueueStore) so the last
  // song is back, paused, after the app or the phone restarts.
  private var lastQueueSave = 0L
  private val queueWriter = Dispatchers.IO.limitedParallelism(1)

  // ---- crossfade -----------------------------------------------------------------------
  // In the last seconds of a song the next one starts, silent, on a second
  // player. Once it plays it becomes the main player, with the queue, and the
  // old one fades out under it (equal-power curve). The new song is never
  // moved back to another player: reloading it there would audibly repeat or
  // skip some milliseconds. Any user action during the fade ends it.
  private class Deck(val stream: PlaybackStream) {
    lateinit var player: ExoPlayer
    lateinit var listener: Player.Listener
    @Volatile var track: android.media.AudioTrack? = null
    var pcm: OutputPcm? = null
  }

  private lateinit var buildDeck: (PlaybackStream) -> Deck
  @Volatile private var main: Deck? = null
  private val mainPlayer get() = main?.player
  /** The next song while it loads. */
  private var incoming: Deck? = null
  /** The previous song while it fades out. */
  private var outgoing: Deck? = null
  private var claimFocus = false
  private var skipFade = false
  /** Lowered by the sleep timer just before it stops the music. */
  private var sleepVolume = 1f
  private val handler = android.os.Handler(android.os.Looper.getMainLooper())
  private val crossfadeTick = object : Runnable {
    override fun run() {
      sleepStep()
      try {
        crossfadeStep()
      } catch (error: RuntimeException) {
        android.util.Log.w("PlaybackService", "Cancelling crossfade", error)
        skipFade = true
        cancelCrossfade()
      }
      (application as App).usbAudio.updateMeter()
      mainPlayer?.let { if (it.isPlaying && SystemClock.elapsedRealtime() - lastQueueSave > 10_000) saveQueue(it) }
      handler.postDelayed(this, if (incoming != null || outgoing != null || sleepVolume < 1f) 50L else 250L)
    }
  }

  private fun sleepStep() {
    val p = mainPlayer ?: return
    val step = sleep.step(p.playWhenReady)
    if (step.stop) p.pause()
    // Bit-perfect output has no volume to turn down: it just stops.
    val volume = if (AudioEq.bypass) 1f else step.volume
    if (volume == sleepVolume) return
    sleepVolume = volume
    if (outgoing == null) p.volume = volume
  }

  /** The player itself stops exactly at the end of the song. */
  private fun applySleep() {
    if (sleep.endOfSong && incoming != null) cancelCrossfade()
    mainPlayer?.pauseAtEndOfMediaItems = sleep.endOfSong
  }

  private fun crossfadeStep() {
    if (AudioEq.bypass) return
    val p = mainPlayer ?: return
    outgoing?.player?.let { old ->
      takeFocus()
      // Ended, or stopped for any other reason.
      if (!old.isPlaying || !p.playWhenReady) return cancelCrossfade()
      val remaining = (old.duration - old.currentPosition).coerceAtLeast(0)
      val elapsed = p.currentPosition.coerceAtLeast(0)
      val x = (elapsed.toFloat() / (elapsed + remaining).coerceAtLeast(1)).coerceIn(0f, 1f)
      old.volume = kotlin.math.cos(x * Math.PI / 2).toFloat() * sleepVolume
      p.volume = kotlin.math.sin(x * Math.PI / 2).toFloat() * sleepVolume
      return
    }
    incoming?.let { deck ->
      val h = deck.player
      val next = p.nextMediaItemIndex
      if (!p.isPlaying || h.playerError != null || h.playbackState == Player.STATE_ENDED ||
          next == C.INDEX_UNSET || p.getMediaItemAt(next).mediaId != h.currentMediaItem?.mediaId) {
        skipFade = true
        cancelCrossfade()
      } else if (h.isPlaying) promote(deck, next)
      return
    }
    val seconds = (application as App).prefs.crossfadeSeconds
    if (skipFade || sleep.endOfSong || seconds <= 0 || !p.isPlaying || p.repeatMode == Player.REPEAT_MODE_ONE) return
    val duration = p.duration
    if (duration == C.TIME_UNSET || duration < (seconds * 2 + 5) * 1000L) return
    val remaining = duration - p.currentPosition
    if (remaining > seconds * 1000L || remaining < 800) return
    val nextIndex = p.nextMediaItemIndex
    if (nextIndex == C.INDEX_UNSET) return
    val next = p.getMediaItemAt(nextIndex)
    if (!next.mediaId.startsWith("t:")) return
    val usb = (application as App).usbAudio
    val deck = buildDeck(PlaybackStream().apply {
      hrtfBudget = usb.stream.hrtfBudget
      confirmedRoute = usb.stream.confirmedRoute
    })
    incoming = deck
    deck.player.run {
      setPreferredAudioDevice(usb.state.value.device)
      playbackParameters = p.playbackParameters
      skipSilenceEnabled = p.skipSilenceEnabled
      volume = 0f
      setMediaItem(withPlayableUri(next))
      prepare()
      play()
    }
  }

  // The song that just started takes over as the main player while it plays.
  private fun promote(deck: Deck, index: Int) {
    val old = main ?: return
    val p = old.player
    val n = deck.player
    val items = (0 until p.mediaItemCount).map(p::getMediaItemAt)
    n.addMediaItems(0, items.subList(0, index))
    n.addMediaItems(items.subList(index + 1, items.size))
    n.setShuffleOrder(p.shuffleOrder)
    n.shuffleModeEnabled = p.shuffleModeEnabled
    n.repeatMode = p.repeatMode

    p.removeListener(old.listener)
    p.pauseAtEndOfMediaItems = true
    // The new player asks for audio focus on the next step. Asking before the
    // old one has let go would pause the song that is fading out.
    p.setAudioAttributes(p.audioAttributes, false)
    p.setHandleAudioBecomingNoisy(false)
    n.setHandleAudioBecomingNoisy(true)
    claimFocus = true

    incoming = null
    outgoing = old
    main = deck
    (application as App).usbAudio.promote(n, deck.stream, deck.track, deck.pcm)
    n.addListener(deck.listener)
    session?.player = n
    songStarted(n, completed = true)
    saveQueue(n)
    keepPlaying(n)
  }

  private fun takeFocus() {
    if (!claimFocus) return
    claimFocus = false
    mainPlayer?.run { setAudioAttributes(audioAttributes, true) }
  }

  /** Drops a loading next song and ends a running fade; the main player plays on. */
  private fun cancelCrossfade() {
    val extra = listOfNotNull(incoming, outgoing)
    incoming = null
    outgoing = null
    extra.forEach { runCatching { it.player.release() } }
    takeFocus()
    mainPlayer?.volume = sleepVolume
  }

  private fun songStarted(player: Player, completed: Boolean) {
    (application as App).servers.preferHome()
    skipFade = false
    flushPlay(player, completed)
    currentId = player.currentMediaItem?.mediaId
    retries = 0
    resetAutoplay()
  }

  override fun onCreate() {
    super.onCreate()
    running = this
    val app = application as App
    val http = DefaultHttpDataSource.Factory()
      .setUserAgent("GharmonizePlayer-Android")
      .setConnectTimeoutMs(10_000)
      .setReadTimeoutMs(30_000)
      .setAllowCrossProtocolRedirects(true)
    val stream = ResolvingDataSource.Factory(DefaultDataSource.Factory(this, http)) { spec -> app.resolveDataSpec(spec) }
    // Songs saved on the phone play from there; the others stream.
    val dataSource = Offline.playbackFactory(this, stream)
    buildDeck = { audio ->
      val deck = Deck(audio)
      val first = main == null
      val controller = { app.usbAudio.takeIf { main === deck } }
      val renderers = object : DefaultRenderersFactory(this) {
        override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink =
          object : androidx.media3.exoplayer.audio.ForwardingAudioSink(DefaultAudioSink.Builder(context)
            .setEnableFloatOutput(true)
            .setAudioOutputProvider(EqOutputProvider(context, audio, { deck.track = it }, controller))
            .setAudioProcessors(arrayOf(EqualizerProcessor(audio)))
            .build()) {
            // MediaCodecAudioRenderer signals a processed stream change here,
            // even for gapless items sharing one AudioTrack and PCM format.
            override fun handleDiscontinuity() {
              audio.boundary++
              super.handleDiscontinuity()
            }
          }
      }
      ExoPlayer.Builder(this, renderers)
        .setMediaSourceFactory(DefaultMediaSourceFactory(dataSource))
        // Only the main player takes audio focus; the next song of a
        // crossfade must not pause it.
        .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), first)
        .setHandleAudioBecomingNoisy(first)
        .setWakeMode(C.WAKE_MODE_NETWORK)
        .build().let { exo ->
          deck.player = exo
          deck.listener = historyListener(exo)
          exo.addAnalyticsListener(object : androidx.media3.exoplayer.analytics.AnalyticsListener {
            override fun onAudioInputFormatChanged(
              eventTime: androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime,
              format: androidx.media3.common.Format,
              decoderReuseEvaluation: androidx.media3.exoplayer.DecoderReuseEvaluation?,
            ) {
              audio.info = StreamInfo.from(format)
              controller()?.sourceChanged(audio.info)
            }

            override fun onAudioTrackInitialized(
              eventTime: androidx.media3.exoplayer.analytics.AnalyticsListener.EventTime,
              audioTrackConfig: AudioSink.AudioTrackConfig,
            ) {
              deck.pcm = with(audioTrackConfig) { OutputPcm(sampleRate, encoding, channelConfig) }
            }
          })
          deck
        }
    }
    val deck = buildDeck(app.usbAudio.stream)
    main = deck
    val player = deck.player
    restoreQueue(player)
    player.addListener(deck.listener)
    app.usbAudio.attach(player) { cancelCrossfade() }
    handler.post(crossfadeTick)
    // While music plays, new releases of followed artists are checked now and then.
    scope.launch {
      while (true) {
        kotlinx.coroutines.delay(30 * 60 * 1000L)
        runCatching { com.gharmonize.player.data.ReleaseNotifier.check(app) }
      }
    }

    val openApp = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    // A library session: the app's own UI, and Android Auto / other media
    // browsers that list mixes, playlists and saved songs (AutoLibrary).
    session = MediaLibrarySession.Builder(this, player, AutoLibrary(this, scope))
      .setSessionActivity(openApp)
      .setBitmapLoader(AuthBitmapLoader(app))
      .build()
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

  // Swiping the app away from recents ends playback as well; stopping (idle)
  // also removes the media notification so nothing keeps the service alive.
  override fun onTaskRemoved(rootIntent: Intent?) {
    mainPlayer?.let { saveQueue(it, now = true) }
    pauseAllPlayersAndStopSelf()
    session?.player?.stop()
  }

  override fun onDestroy() {
    handler.removeCallbacks(crossfadeTick)
    (application as App).usbAudio.detach()
    cancelCrossfade()
    mainPlayer?.let { saveQueue(it, now = true) }
    session?.run {
      flushPlay(player, completed = false)
      player.release()
      release()
    }
    session = null
    scope.cancel()
    if (running === this) running = null
    sleep.set(SleepTimer.OFF)
    super.onDestroy()
  }

  private fun historyListener(player: ExoPlayer) = object : Player.Listener {
    override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
      // A restored queue waits unprepared: play from anywhere (app, queue,
      // notification, headset) loads it first.
      if (playWhenReady && player.playbackState == Player.STATE_IDLE && player.mediaItemCount > 0) player.prepare()
      // Paused by the user (or focus loss) during a fade: the other song stops too.
      if (!playWhenReady) cancelCrossfade()
      if (reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
        sleep.set(SleepTimer.OFF)
        applySleep()
      }
    }

    override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
      if (reason == Player.DISCONTINUITY_REASON_SEEK) {
        skipFade = false
        cancelCrossfade()
      }
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
      if (isPlaying) playingSince = SystemClock.elapsedRealtime()
      else if (playingSince > 0) {
        playedMs += SystemClock.elapsedRealtime() - playingSince
        playingSince = 0
      }
    }

    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
      cancelCrossfade()
      songStarted(player, completed = reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO)
    }

    override fun onPlaybackStateChanged(state: Int) {
      if (state == Player.STATE_IDLE || state == Player.STATE_ENDED) cancelCrossfade()
      if (state == Player.STATE_ENDED) {
        flushPlay(player, completed = true)
      }
    }

    override fun onEvents(source: Player, events: Player.Events) {
      if (events.contains(Player.EVENT_REPEAT_MODE_CHANGED)) resetAutoplay()
      if (events.containsAny(
        Player.EVENT_MEDIA_ITEM_TRANSITION, Player.EVENT_TIMELINE_CHANGED, Player.EVENT_PLAY_WHEN_READY_CHANGED,
        Player.EVENT_POSITION_DISCONTINUITY, Player.EVENT_REPEAT_MODE_CHANGED, Player.EVENT_SHUFFLE_MODE_ENABLED_CHANGED,
      )) saveQueue(player)
      if (events.containsAny(
        Player.EVENT_MEDIA_ITEM_TRANSITION, Player.EVENT_TIMELINE_CHANGED, Player.EVENT_PLAYBACK_STATE_CHANGED,
        Player.EVENT_PLAY_WHEN_READY_CHANGED, Player.EVENT_REPEAT_MODE_CHANGED, Player.EVENT_SHUFFLE_MODE_ENABLED_CHANGED,
      )) keepPlaying(player)
    }

    // The home ↔ Tailscale switch breaks the open connection: re-resolve the
    // server and continue from the same position (a few times per track).
    override fun onPlayerError(error: PlaybackException) {
      cancelCrossfade()
      // A decoder/DSP failure is not a connectivity change. Reopening the
      // same faulty block repeatedly also stalls the queue.
      if (error.errorCode == PlaybackException.ERROR_CODE_FAILED_RUNTIME_CHECK ||
          error.errorCode == PlaybackException.ERROR_CODE_UNSPECIFIED) return
      val now = SystemClock.elapsedRealtime()
      if (now - lastRetryAt > 60_000) retries = 0
      if (retries >= 3) return
      retries++
      lastRetryAt = now
      (application as App).servers.invalidate()
      val pos = player.currentPosition
      player.prepare()
      // Loads again; a paused song stays paused.
      player.seekTo(pos)
    }
  }

  private fun restoreQueue(player: ExoPlayer) {
    val saved = QueueStore.read(this) ?: return
    player.shuffleModeEnabled = saved.shuffle
    player.repeatMode = saved.repeatMode
    // Not prepared: nothing loads or plays until the user presses play.
    player.setMediaItems(saved.items, saved.index, saved.positionMs)
  }

  private fun saveQueue(player: Player, now: Boolean = false) {
    lastQueueSave = SystemClock.elapsedRealtime()
    val snapshot = runCatching { QueueStore.snapshot(player) }.getOrElse { return }
    if (now) QueueStore.write(this, snapshot)
    else scope.launch(queueWriter) { QueueStore.write(this@PlaybackService, snapshot) }
  }

  private fun resetAutoplay() {
    autoplayRevision++
    autoplayJob?.cancel()
    autoplayJob = null
    autoplayAttempted = false
    autoplayAttemptedAtEnd = false
    skipWhenContinued = false
  }

  // Nothing of the queue is left after the current song. With "repeat all" a
  // list the user chose starts again; one song picked alone (a search result)
  // is not a list and continues with similar ones.
  private fun needsContinuation(player: Player): Boolean {
    val timeline = player.currentTimeline
    if (timeline.isEmpty || player.repeatMode == Player.REPEAT_MODE_ONE) return false
    if (timeline.getNextWindowIndex(player.currentMediaItemIndex, Player.REPEAT_MODE_OFF, player.shuffleModeEnabled) != C.INDEX_UNSET) return false
    if (player.repeatMode == Player.REPEAT_MODE_OFF) return true
    return (0 until player.mediaItemCount).count { player.getMediaItemAt(it).mediaMetadata.extras?.getBoolean("auto") != true } <= 1
  }

  /** "Next" on the last song: waits for the continuation, asking again if needed. */
  private fun continueNow(): Boolean {
    val player = mainPlayer ?: return false
    if (!(application as App).prefs.autoplay || !needsContinuation(player) ||
      player.currentMediaItem?.mediaMetadata?.extras?.getBoolean("downloadsOnly") == true) return false
    skipWhenContinued = true
    if (autoplayJob?.isActive == true) return true
    autoplayAttempted = false
    autoplayAttemptedAtEnd = false
    keepPlaying(player)
    return true
  }

  /** Fetch a continuation as soon as playback reaches the last queue item. */
  private fun keepPlaying(player: ExoPlayer) {
    val app = application as App
    if (!app.prefs.autoplay || autoplayJob?.isActive == true || !needsContinuation(player)) return
    if (!skipWhenContinued && (!player.playWhenReady || player.playbackState == Player.STATE_IDLE)) return
    val item = player.currentMediaItem ?: return
    if (item.mediaMetadata.extras?.getBoolean("downloadsOnly") == true) return
    val ended = player.playbackState == Player.STATE_ENDED
    if (autoplayAttemptedAtEnd || (autoplayAttempted && !ended)) return
    autoplayAttempted = true
    autoplayAttemptedAtEnd = ended
    val revision = autoplayRevision
    val queue = (0 until player.mediaItemCount).map(player::getMediaItemAt)
    autoplayJob = scope.launch(Dispatchers.Main) {
      val next = autoplayItems(app.api, item, queue)
      if (next.isEmpty() && revision == autoplayRevision) skipWhenContinued = false
      if (next.isEmpty() || session?.player !== player || revision != autoplayRevision ||
        player.currentMediaItem?.mediaId != item.mediaId || !needsContinuation(player) || !app.prefs.autoplay) return@launch
      val resume = skipWhenContinued || (player.playWhenReady && player.playbackState == Player.STATE_ENDED)
      autoplayJob = null
      player.addMediaItems(next)
      if (resume) {
        player.seekToNextMediaItem()
        player.play()
      }
    }
  }

  private fun flushPlay(player: Player, completed: Boolean) {
    if (playingSince > 0) {
      playedMs += SystemClock.elapsedRealtime() - playingSince
      playingSince = if (player.isPlaying) SystemClock.elapsedRealtime() else 0
    }
    val id = currentId
    val ms = playedMs
    playedMs = 0
    if (id == null || !id.startsWith("t:")) return
    if (ms < 1000 && !completed) return
    val trackId = id.removePrefix("t:").toLongOrNull() ?: return
    scope.launch { runCatching { (application as App).api.recordPlay(trackId, ms, completed) } }
  }

  companion object {
    @android.annotation.SuppressLint("StaticFieldLeak") // cleared in onDestroy
    private var running: PlaybackService? = null

    val sleep = SleepTimer()

    fun setSleep(choice: Int) {
      sleep.set(if (running == null) SleepTimer.OFF else choice)
      running?.applySleep()
    }

    /** True when "next" is taken care of: similar songs follow the last one. */
    fun continueQueue(): Boolean = running?.continueNow() == true

    /** "t:<trackId>" → library stream, "p:<uri>" → online preview clip (https or ghp://preview/…). */
    fun withPlayableUri(item: MediaItem): MediaItem {
      val id = item.mediaId
      val uri = when {
        id.startsWith("t:") -> App.streamUri(id.removePrefix("t:").toLong())
        id.startsWith("p:") -> Uri.parse(id.removePrefix("p:"))
        else -> item.localConfiguration?.uri ?: item.requestMetadata.mediaUri
      }
      return if (uri == null) item else item.buildUpon().setUri(uri).build()
    }
  }
}

/** Loads notification / lock screen artwork with the device token. */
@OptIn(UnstableApi::class)
class AuthBitmapLoader(private val app: App) : BitmapLoader {
  private val executor = MoreExecutors.listeningDecorator(Executors.newSingleThreadExecutor())

  override fun supportsMimeType(mimeType: String): Boolean = mimeType.startsWith("image/")

  override fun decodeBitmap(data: ByteArray): ListenableFuture<Bitmap> = executor.submit<Bitmap> {
    BitmapFactory.decodeByteArray(data, 0, data.size) ?: throw IOException("Could not decode artwork")
  }

  override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> = executor.submit<Bitmap> {
    app.images.loadBlocking(uri, 512) ?: throw IOException("Could not load artwork")
  }
}
