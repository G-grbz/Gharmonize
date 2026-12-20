package com.gharmonize.player.playback

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioMixerAttributes
import android.media.AudioRouting
import android.media.AudioTrack
import com.gharmonize.player.App
import java.security.MessageDigest
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.OptIn
import androidx.annotation.RequiresApi
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.audio.AudioSink
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

data class OutputPcm(val rate: Int, val encoding: Int, val mask: Int) {
  @RequiresApi(34)
  fun matchesBitPerfect(behavior: Int, sampleRate: Int, pcmEncoding: Int, channelMask: Int): Boolean =
    behavior == AudioMixerAttributes.MIXER_BEHAVIOR_BIT_PERFECT &&
      rate == sampleRate && encoding == pcmEncoding && mask == channelMask
}

internal fun isUsbOutput(type: Int, sink: Boolean) = sink &&
  (type == AudioDeviceInfo.TYPE_USB_DEVICE || type == AudioDeviceInfo.TYPE_USB_HEADSET)

// A generic USB device or Bluetooth A2DP sink might be a speaker.
// Only enable binaural processing automatically on unambiguous routes.
internal fun headphoneRoute(type: Int?) = when (type) {
  AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_WIRED_HEADSET,
  AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLE_HEADSET -> true
  else -> false
}

internal fun needsHeadphoneConfirmation(type: Int?) =
  type == AudioDeviceInfo.TYPE_USB_DEVICE || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP

enum class Exclusive { OFF, REQUESTED, ACTIVE, UNAVAILABLE }

internal fun outputIdentity(type: Int, name: String, address: String): String {
  // ALSA card addresses change after unplugging. Bluetooth addresses are
  // stable when supplied by Android. Keep only a digest in preferences.
  val suffix = if (isUsbOutput(type, true)) "" else address
  return MessageDigest.getInstance("SHA-256").digest("$type|$name|$suffix".toByteArray())
    .take(12).joinToString("") { "%02x".format(it) }
}

data class UsbState(
  val devices: List<AudioDeviceInfo> = emptyList(),
  val device: AudioDeviceInfo? = null,
  val output: OutputPcm? = null,
  val source: StreamInfo = StreamInfo(),
  val routed: AudioDeviceInfo? = null,
  val profileKey: String = "",
  val remembered: Boolean = false,
  val exclusive: Exclusive = Exclusive.OFF,
  val bypass: Boolean = false,
  val mixerAccepted: Boolean = false,
  val hrtfBudget: Boolean = true,
  val confirmedRouteId: Int = 0,
  val activeIntensity: Int = 0,
  val layers: Int = 0,
  val activeSpatial: SpatialProfile = SpatialProfile.OFF,
) {
  val confirmedHeadphones get() = confirmedRouteId != 0 && confirmedRouteId == routed?.id
  // A new AudioTrack can replace the last one on the same DAC. Another
  // output needs its own answer, which is then remembered for that device.
  internal fun confirmationFor(id: Int?) = if (id == null || id == confirmedRouteId) confirmedRouteId else 0
}

/** Owned by the app, attached to PlaybackService only while the session exists. */
@OptIn(UnstableApi::class)
class UsbAudio(context: Context) : AudioDeviceCallback(), AnalyticsListener, Player.Listener {
  private val prefs = (context.applicationContext as App).prefs
  private val handler = Handler(Looper.getMainLooper())
  private var track: AudioTrack? = null
  private val routingListener = AudioRouting.OnRoutingChangedListener { routing ->
    if (routing === track) refreshRoute()
  }
  private val manager = context.getSystemService(AudioManager::class.java)!!
  private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()
  private val budget = context.getSystemService(android.app.ActivityManager::class.java)?.isLowRamDevice == false &&
    Runtime.getRuntime().availableProcessors() >= 2
  private val current = MutableStateFlow(UsbState(hrtfBudget = budget))
  val state = current.asStateFlow()
  // Belongs to the main player and changes with it at a crossfade.
  @Volatile internal var stream = PlaybackStream().apply {
    hrtfBudget = budget
    confirmedRoute = { current.value.let { if (it.confirmedHeadphones) it.routed?.id ?: 0 else 0 } }
  }
    private set

  fun confirmHeadphones(enabled: Boolean) {
    val s = current.value
    val route = s.routed ?: return
    if (!needsHeadphoneConfirmation(route.type)) return
    prefs.setHeadphones(identity(route), enabled)
    current.value = s.copy(confirmedRouteId = if (enabled) route.id else 0)
  }
  private val level = MutableStateFlow(0)
  val limiter = level.asStateFlow()

  // Use the service's existing progress tick. Only publish a changed tenth
  // of a dB while the signal path is visible.
  fun updateMeter() {
    val spatial = stream.activeSpatial
    val layers = stream.layers
    val intensity = stream.activeIntensity
    val s = current.value
    if (s.output != null && (s.activeSpatial != spatial || s.activeIntensity != intensity ||
        s.layers != layers || s.hrtfBudget != stream.hrtfBudget))
      current.value = s.copy(activeSpatial = spatial, activeIntensity = intensity, layers = layers, hrtfBudget = stream.hrtfBudget)
    if (!stream.metering) return
    level.value = if (player?.isPlaying == true) (200 * kotlin.math.log10(stream.reduction)).toInt() else 0
  }

  private var player: ExoPlayer? = null
  private var cancelFade: (() -> Unit)? = null
  private var previousSpeed = PlaybackParameters.DEFAULT
  private var previousSkip = false

  fun attach(main: ExoPlayer, cancelCrossfade: () -> Unit) {
    player = main
    cancelFade = cancelCrossfade
    main.addAnalyticsListener(this)
    main.addListener(this)
    manager.registerAudioDeviceCallback(this, handler)
    refresh()
  }

  /** A crossfade made another, already playing player the main one. */
  internal fun promote(next: ExoPlayer, nextStream: PlaybackStream, nextTrack: AudioTrack?, pcm: OutputPcm?) {
    player?.removeAnalyticsListener(this)
    player?.removeListener(this)
    nextStream.metering = stream.metering
    stream.metering = false
    stream = nextStream
    player = next
    next.addAnalyticsListener(this)
    next.addListener(this)
    current.value = current.value.copy(source = nextStream.info, output = pcm ?: current.value.output)
    // Its route is known already. Clearing it would restart headphone effects.
    runCatching { track?.removeOnRoutingChangedListener(routingListener) }
    track = nextTrack
    runCatching { nextTrack?.addOnRoutingChangedListener(routingListener, handler) }
    refreshRoute()
  }

  fun detach() {
    manager.unregisterAudioDeviceCallback(this)
    watch(null)
    player?.removeAnalyticsListener(this)
    player?.removeListener(this)
    clearMixer()
    AudioEq.bypass = false
    useProfile("")
    stream.info = StreamInfo()
    stream.hrtfBudget = budget
    stream.reduction = 1.0
    current.value = UsbState(hrtfBudget = budget)
    player = null
    cancelFade = null
  }

  override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = refresh()
  override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
    val s = current.value
    if (removedDevices.any { it.id == s.confirmedRouteId }) current.value = s.copy(confirmedRouteId = 0)
    refresh()
  }

  private fun refresh() {
    val main = player ?: return
    val devices = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).filter {
      isUsbOutput(it.type, it.isSink)
    }
    val old = current.value.device
    val retained = devices.firstOrNull { it.id == old?.id }
    if (old != null && retained == null) {
      // Do not let a disconnected DAC suddenly play through the speakers.
      main.pause()
      setBypass(false, persist = false)
    }
    current.value = current.value.copy(devices = devices)
    route(retained ?: devices.firstOrNull())
  }

  fun route(device: AudioDeviceInfo?) {
    val main = player ?: return
    val old = current.value
    if (device?.id == old.device?.id) return
    if (device != null && old.devices.none { it.id == device.id }) return
    setBypass(false, persist = false)
    cancelFade?.invoke()
    stream.routeId = 0
    stream.headphones = false
    main.setPreferredAudioDevice(device)
    current.value = current.value.copy(device = device, routed = null, confirmedRouteId = 0, exclusive = Exclusive.OFF)
    loadDevice(device)
    refreshRoute()
  }

  private fun useProfile(key: String) {
    val remembered = prefs.useOutput(key)
    AudioEq.load(prefs)
    AutoEq.restore(prefs)
    AudioTools.load(prefs)
    current.value = current.value.copy(profileKey = key, remembered = remembered)
  }

  private fun identity(device: AudioDeviceInfo) = outputIdentity(device.type, device.productName.toString(),
    if (Build.VERSION.SDK_INT >= 28) device.address.orEmpty() else "")

  private fun loadDevice(device: AudioDeviceInfo?) {
    val key = device?.let(::identity).orEmpty()
    if (key == current.value.profileKey) return
    useProfile(key)
    if (device != null && device.id == current.value.device?.id && prefs.rememberedBypass) {
      setBypass(true, persist = false)
    }
  }

  fun remember(enabled: Boolean) {
    val s = current.value
    if (s.profileKey.isEmpty()) return
    prefs.rememberOutput(s.profileKey, enabled)
    prefs.rememberedBypass = s.bypass
    useProfile(s.profileKey)
  }

  private fun observeRoute(device: AudioDeviceInfo?) {
    if (device == null) return
    stream.routeId = device.id
    stream.headphones = headphoneRoute(device.type)
    if (current.value.routed?.id == device.id) return
    val old = current.value
    val known = needsHeadphoneConfirmation(device.type) && prefs.isHeadphones(identity(device))
    current.value = old.copy(routed = device, confirmedRouteId = if (known) device.id else old.confirmationFor(device.id))
    if (current.value.device == null) loadDevice(device)
  }

  // AudioTrack may not yet be playing when the sink is created. Routing
  // callbacks can also precede the switch. Retry briefly, never poll at idle.
  private var attempts = 0
  private val routeCheck = object : Runnable {
    override fun run() {
      val state = current.value
      val active = track ?: return
      if (player?.isPlaying != true || state.exclusive == Exclusive.ACTIVE) return
      val actual = runCatching { active.routedDevice }.getOrNull()
      if (actual != null) observeRoute(actual)
      else if (state.routed != null) {
        stream.routeId = 0
        stream.headphones = false
        current.value = state.copy(routed = null)
      }
      if (actual != null && (state.device == null || actual.id == state.device.id)) return
      if (attempts < 4) handler.postDelayed(this, 100L shl attempts++)
    }
  }

  fun refreshRoute() {
    handler.removeCallbacks(routeCheck)
    attempts = 0
    if (track != null && player?.isPlaying == true) handler.post(routeCheck)
  }

  private fun watch(next: AudioTrack?) {
    handler.removeCallbacks(routeCheck)
    runCatching { track?.removeOnRoutingChangedListener(routingListener) }
    stream.routeId = 0
    stream.headphones = false
    track = next
    if (next == null) return
    current.value = current.value.copy(routed = null)
    runCatching { next.addOnRoutingChangedListener(routingListener, handler) }
    refreshRoute()
  }

  internal fun watchOutput(next: AudioTrack?) {
    handler.post { if (player != null) watch(next) }
  }

  override fun onIsPlayingChanged(isPlaying: Boolean) {
    if (isPlaying) refreshRoute() else handler.removeCallbacks(routeCheck)
  }

  internal fun sourceChanged(info: StreamInfo) {
    current.value = current.value.copy(source = info)
  }

  private fun restartOutput() {
    val main = player ?: return
    if (main.playbackState == Player.STATE_READY || main.playbackState == Player.STATE_BUFFERING) {
      main.stop()
      main.prepare()
    }
  }

  fun exclusive(enabled: Boolean) {
    val s = current.value
    if (!s.bypass || s.device == null) return
    clearMixer()
    current.value = s.copy(exclusive = if (enabled) Exclusive.REQUESTED else Exclusive.OFF, mixerAccepted = false)
    restartOutput()
  }

  internal fun exclusiveResult(id: Int, accepted: Boolean, restart: Boolean = false) {
    handler.post {
      val s = current.value
      if (s.device?.id != id || !s.bypass || s.exclusive !in listOf(Exclusive.REQUESTED, Exclusive.ACTIVE)) return@post
      current.value = s.copy(exclusive = if (accepted) Exclusive.ACTIVE else Exclusive.UNAVAILABLE,
        routed = if (accepted) s.device else null)
      if (restart) restartOutput() else if (!accepted) requestMixer()
    }
  }

  fun setBypass(enabled: Boolean, persist: Boolean = true) {
    val main = player ?: return
    val old = current.value
    if (enabled == old.bypass || (enabled && old.device == null)) return
    if (enabled) {
      cancelFade?.invoke()
      previousSpeed = main.playbackParameters
      previousSkip = main.skipSilenceEnabled
      main.playbackParameters = PlaybackParameters.DEFAULT
      main.skipSilenceEnabled = false
    } else {
      clearMixer()
      main.playbackParameters = previousSpeed
      main.skipSilenceEnabled = previousSkip
    }
    AudioEq.bypass = enabled
    if (enabled) stream.activeSpatial = SpatialProfile.OFF
    if (persist) prefs.rememberedBypass = enabled
    current.value = old.copy(bypass = enabled, mixerAccepted = false, exclusive = Exclusive.OFF)
    if (old.exclusive == Exclusive.ACTIVE || old.exclusive == Exclusive.REQUESTED) restartOutput()
    if (enabled) requestMixer()
  }

  override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
    if (AudioEq.bypass && playbackParameters != PlaybackParameters.DEFAULT) {
      player?.playbackParameters = PlaybackParameters.DEFAULT
    }
  }

  override fun onSkipSilenceEnabledChanged(eventTime: AnalyticsListener.EventTime, skipSilenceEnabled: Boolean) {
    if (AudioEq.bypass && skipSilenceEnabled) player?.skipSilenceEnabled = false
  }

  // AudioTrack reports the actual sink PCM, not the compressed source format.
  override fun onAudioTrackInitialized(eventTime: AnalyticsListener.EventTime, audioTrackConfig: AudioSink.AudioTrackConfig) {
    if (player == null) return
    val pcm = with(audioTrackConfig) { OutputPcm(sampleRate, encoding, channelConfig) }
    if (pcm == current.value.output) return
    clearMixer()
    current.value = current.value.copy(output = pcm, mixerAccepted = false)
    requestMixer()
  }

  override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
    // Relinquish exclusive access on pause. The service prepares the saved
    // queue position on the next play request.
    if (!playWhenReady && current.value.exclusive == Exclusive.ACTIVE) {
      current.value = current.value.copy(exclusive = Exclusive.REQUESTED, routed = null)
      player?.stop()
    }
  }

  override fun onPlaybackStateChanged(playbackState: Int) {
    if (playbackState == Player.STATE_IDLE || playbackState == Player.STATE_ENDED) {
      clearMixer()
      watch(null)
      val s = current.value
      stream.layers = 0
      stream.activeSpatial = SpatialProfile.OFF
      current.value = s.copy(activeSpatial = SpatialProfile.OFF, activeIntensity = 0, layers = 0, output = null,
        confirmedRouteId = 0, mixerAccepted = false, routed = null,
        exclusive = if (s.exclusive == Exclusive.ACTIVE) Exclusive.REQUESTED else s.exclusive)
    }
  }

  private fun clearMixer() {
    val old = current.value
    val device = old.device ?: return
    if (Build.VERSION.SDK_INT >= 34 && old.mixerAccepted) {
      runCatching { manager.clearPreferredMixerAttributes(attributes, device) }
    }
  }

  private fun requestMixer() {
    val s = current.value
    val device = s.device ?: return
    val pcm = s.output ?: return
    if (s.exclusive == Exclusive.REQUESTED || s.exclusive == Exclusive.ACTIVE) return
    if (s.bypass && Build.VERSION.SDK_INT >= 34) {
      current.value = s.copy(mixerAccepted = runCatching { matchMixer(device, pcm) }.getOrDefault(false))
    }
  }

  @RequiresApi(34)
  private fun matchMixer(device: AudioDeviceInfo, pcm: OutputPcm): Boolean {
    val match = manager.getSupportedMixerAttributes(device).firstOrNull {
      pcm.matchesBitPerfect(it.mixerBehavior, it.format.sampleRate, it.format.encoding, it.format.channelMask)
    } ?: return false
    return manager.setPreferredMixerAttributes(attributes, device, match)
  }
}
