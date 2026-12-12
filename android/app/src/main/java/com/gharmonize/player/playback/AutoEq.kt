package com.gharmonize.player.playback

import com.gharmonize.player.data.Prefs
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class FilterType { PK, LSC, HSC }

data class EqFilter(val type: FilterType, val hz: Double, val db: Double, val q: Double) {
  init {
    require(hz in 1.0..96000.0 && db in -24.0..24.0 && q in 0.1..30.0)
  }
}

class HeadphoneProfile(
  val model: String, val source: String, val preampDb: Double, val filters: List<EqFilter>,
) {
  val id = "$model\t$source"

  init {
    require(model.isNotBlank() && source.isNotBlank() && preampDb in -48.0..12.0)
    require(filters.size in 1..MAX_FILTERS)
  }

  companion object {
    const val MAX_FILTERS = 16

    // A local document picker can feed ParametricEQ text here. A CSV adapter
    // can construct the same validated model without touching playback.
    fun parse(model: String, source: String, text: String): HeadphoneProfile {
      val lines = text.trim().lines()
      require(lines.size in 2..MAX_FILTERS + 1)
      val header = lines.first()
      require(header.startsWith("Preamp: ") && header.endsWith(" dB"))
      val preamp = header.removePrefix("Preamp: ").removeSuffix(" dB").toDouble()
      val filters = lines.drop(1).map { line ->
        val parts = line.split(' ')
        require(parts.size == 12 && parts[0] == "Filter" && parts[2] == "ON" &&
          parts[4] == "Fc" && parts[6] == "Hz" && parts[7] == "Gain" &&
          parts[9] == "dB" && parts[10] == "Q")
        EqFilter(FilterType.valueOf(parts[3]), parts[5].toDouble(), parts[8].toDouble(), parts[11].toDouble())
      }
      return HeadphoneProfile(model, source, preamp, filters)
    }
  }
}

object AutoEq {
  private val selection = MutableStateFlow<HeadphoneProfile?>(null)
  val selected = selection.asStateFlow()
  var profiles = emptyList<HeadphoneProfile>()
    private set

  fun catalog(text: String): List<HeadphoneProfile> = text.replace("\r\n", "\n").trim().split("\n\n").map { block ->
    val (model, source) = block.substringBefore('\n').split('\t')
    HeadphoneProfile.parse(model, source, block.substringAfter('\n'))
  }

  fun load(prefs: Prefs, text: String) {
    profiles = catalog(text)
    restore(prefs)
  }

  fun restore(prefs: Prefs) {
    val saved = prefs.autoEqProfile
    selection.value = profiles.firstOrNull { it.id == saved }
  }

  fun select(prefs: Prefs, profile: HeadphoneProfile?) {
    prefs.autoEqProfile = profile?.id
    selection.value = profile
  }
}
