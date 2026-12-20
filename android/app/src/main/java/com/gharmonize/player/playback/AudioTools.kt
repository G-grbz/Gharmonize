package com.gharmonize.player.playback

import androidx.annotation.OptIn
import androidx.media3.common.Format
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.metadata.id3.TextInformationFrame
import androidx.media3.extractor.metadata.vorbis.VorbisComment
import com.gharmonize.player.data.Prefs
import kotlin.math.log10
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class ReplayMode { OFF, TRACK, ALBUM }
enum class Crossfeed(val mix: Double) { OFF(0.0), LIGHT(0.12), MEDIUM(0.22), STRONG(0.32) }

data class Effects(
  val parametric: HeadphoneProfile? = null,
  val replay: ReplayMode = ReplayMode.OFF,
  val crossfeed: Crossfeed = Crossfeed.OFF,
  val peqEnabled: Boolean = true,
  val spatial: SpatialProfile = SpatialProfile.OFF,
  val intensity: Int = 70,
) {
  // Resolve immutable measurement tables on the settings thread, never in queueInput.
  internal val hrtf: HrtfSource? = if (spatial == SpatialProfile.BINAURAL_HRTF && intensity > 0) Kemar else null
  val activePeq get() = if (peqEnabled) parametric else null
}

object AudioTools {
  private val active = MutableStateFlow(Effects())
  val effects = active.asStateFlow()

  fun load(prefs: Prefs) {
    val manual = prefs.parametric?.let { runCatching { ProfileFile.read(it) }.getOrNull() }
    active.value = Effects(manual, ReplayMode.entries.firstOrNull { it.name == prefs.replay } ?: ReplayMode.OFF,
      Crossfeed.entries.firstOrNull { it.name == prefs.crossfeed } ?: Crossfeed.OFF, prefs.peqEnabled,
      SpatialProfile.saved(prefs.spatial), prefs.spatialIntensity)
  }

  fun update(prefs: Prefs, next: Effects) {
    val old = active.value
    if (next.parametric !== old.parametric) prefs.parametric = next.parametric?.let { ProfileFile.write(it, false) }
    if (next.peqEnabled != old.peqEnabled) prefs.peqEnabled = next.peqEnabled
    if (next.replay != old.replay) prefs.replay = next.replay.name
    if (next.crossfeed != old.crossfeed) prefs.crossfeed = next.crossfeed.name
    if (next.spatial != old.spatial) prefs.spatial = next.spatial.name
    if (next.intensity != old.intensity) prefs.spatialIntensity = next.intensity
    active.value = next
  }
}

object ProfileFile {
  const val LIMIT = 32768
  fun read(text: String): HeadphoneProfile {
    require(text.length <= LIMIT)
    val body = text.removePrefix("\uFEFF").trim()
    if (body.startsWith("Preamp:")) return HeadphoneProfile.parse("PEQ", "TXT", body)
    val rows = body.lines()
    require(rows.size in 3..HeadphoneProfile.MAX_FILTERS + 2 && rows[1] == "type,hz,db,q")
    require(rows[0].startsWith("preamp,"))
    val gain = rows[0].substringAfter(',').toDouble()
    val filters = rows.drop(2).map { line ->
      val values = line.split(',')
      require(values.size == 4)
      EqFilter(FilterType.valueOf(values[0]), values[1].toDouble(), values[2].toDouble(), values[3].toDouble())
    }
    return HeadphoneProfile("PEQ", "CSV", gain, filters)
  }

  fun write(profile: HeadphoneProfile, csv: Boolean) = buildString {
    if (csv) append("preamp,${profile.preampDb}\ntype,hz,db,q\n")
    else append("Preamp: ${profile.preampDb} dB\n")
    profile.filters.forEachIndexed { i, f ->
      if (csv) append("${f.type},${f.hz},${f.db},${f.q}\n")
      else append("Filter ${i + 1}: ON ${f.type} Fc ${f.hz} Hz Gain ${f.db} dB Q ${f.q}\n")
    }
  }
}

data class ReplayTags(val track: Double? = null, val album: Double? = null,
  val trackPeak: Double? = null, val albumPeak: Double? = null) {

  fun gain(mode: ReplayMode): Double? {
    if (mode == ReplayMode.OFF) return null
    val useAlbum = mode == ReplayMode.ALBUM && album != null
    val gain = (if (useAlbum) album else track) ?: return null
    val peak = if (useAlbum) albumPeak ?: trackPeak else trackPeak
    return if (peak == null) gain else minOf(gain, -20 * log10(peak))
  }

  fun tag(name: String, value: String): ReplayTags {
    val number = value.trim().lowercase().removeSuffix("db").trim().toDoubleOrNull() ?: return this
    return when (name.uppercase()) {
      "REPLAYGAIN_TRACK_GAIN" -> if (number in -60.0..24.0) copy(track = number) else this
      "REPLAYGAIN_ALBUM_GAIN" -> if (number in -60.0..24.0) copy(album = number) else this
      "REPLAYGAIN_TRACK_PEAK" -> if (number in 0.000001..64.0) copy(trackPeak = number) else this
      "REPLAYGAIN_ALBUM_PEAK" -> if (number in 0.000001..64.0) copy(albumPeak = number) else this
      else -> this
    }
  }
}

data class StreamInfo(val codec: String = "", val rate: Int = 0, val encoding: Int = 0,
  val channels: Int = 0, val tags: ReplayTags = ReplayTags(), val bitrate: Int = 0, val peakOnly: Boolean = false) {
  companion object {
    @OptIn(UnstableApi::class)
    fun from(format: Format): StreamInfo {
      var tags = ReplayTags()
      format.metadata?.let { metadata ->
        for (i in 0 until metadata.length()) {
          when (val entry = metadata[i]) {
            is VorbisComment -> tags = tags.tag(entry.key, entry.value)
            is TextInformationFrame -> if (entry.id == "TXXX" || entry.id == "TXX") {
              tags = tags.tag(entry.description.orEmpty(), entry.values.firstOrNull().orEmpty())
            }
          }
        }
      }
      return StreamInfo(format.sampleMimeType.orEmpty().removePrefix("audio/"), format.sampleRate,
        format.pcmEncoding, format.channelCount, tags,
        format.averageBitrate.takeIf { it > 0 } ?: format.peakBitrate.coerceAtLeast(0),
        format.averageBitrate <= 0 && format.peakBitrate > 0)
    }
  }
}

internal object DspLayer {
  const val CROSS = 1
  const val REPLAY = 2
  const val AUTO = 4
  const val PEQ = 8
  const val GRAPHIC = 16
  const val SPATIAL = 32
}

// Each player (including the crossfade helper) has its own track metadata.
class PlaybackStream {
  @Volatile internal var headphones = false
  @Volatile internal var routeId = 0
  // Only the permission is shared with the helper, never audio or filter state.
  internal var confirmedRoute: () -> Int = { 0 }
  internal val onHeadphones get() = headphones || (routeId != 0 && routeId == confirmedRoute())
  @Volatile internal var hrtfBudget = true
  @Volatile internal var boundary = 0
  @Volatile internal var layers = 0
  @Volatile internal var activeIntensity = 0
  @Volatile internal var activeSpatial = SpatialProfile.OFF
  @Volatile var info = StreamInfo()
  @Volatile var metering = false
  @Volatile var reduction = 1.0
  private var samples = 0
  private var minimum = 1.0

  fun meter(count: Int, samplesPerSecond: Int, ratio: Double) {
    if (!metering) return
    minimum = minOf(minimum, ratio)
    samples += count
    if (samples >= samplesPerSecond / 4) {
      reduction = minimum
      minimum = 1.0
      samples = 0
    }
  }
}
