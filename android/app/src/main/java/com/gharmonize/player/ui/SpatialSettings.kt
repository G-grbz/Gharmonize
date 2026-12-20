package com.gharmonize.player.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.gharmonize.player.R
import com.gharmonize.player.playback.*
import kotlin.math.roundToInt

internal val SpatialProfile.title get() = when (this) {
  SpatialProfile.OFF -> R.string.spatial_off
  SpatialProfile.CINEMA_WIDE -> R.string.spatial_cinema
  SpatialProfile.RESONANCE -> R.string.spatial_resonance
  SpatialProfile.PRECISION -> R.string.spatial_precision
  SpatialProfile.IMMERSIVE_BASS -> R.string.spatial_bass
  SpatialProfile.WARM_STUDIO -> R.string.spatial_warm
  SpatialProfile.REFERENCE -> R.string.spatial_reference
  SpatialProfile.BINAURAL_HRTF -> R.string.spatial_hrtf
}

private val SpatialProfile.description get() = when (this) {
  SpatialProfile.OFF -> R.string.spatial_off_desc
  SpatialProfile.CINEMA_WIDE -> R.string.spatial_cinema_desc
  SpatialProfile.RESONANCE -> R.string.spatial_resonance_desc
  SpatialProfile.PRECISION -> R.string.spatial_precision_desc
  SpatialProfile.IMMERSIVE_BASS -> R.string.spatial_bass_desc
  SpatialProfile.WARM_STUDIO -> R.string.spatial_warm_desc
  SpatialProfile.REFERENCE -> R.string.spatial_reference_desc
  SpatialProfile.BINAURAL_HRTF -> R.string.spatial_hrtf_desc
}

private val SpatialProfile.icon: ImageVector get() = when (this) {
  SpatialProfile.OFF -> Icons.Outlined.PowerSettingsNew
  SpatialProfile.CINEMA_WIDE -> Icons.Outlined.Movie
  SpatialProfile.RESONANCE -> Icons.Outlined.SurroundSound
  SpatialProfile.PRECISION -> Icons.Outlined.CenterFocusStrong
  SpatialProfile.IMMERSIVE_BASS -> Icons.Outlined.Speaker
  SpatialProfile.WARM_STUDIO -> Icons.Outlined.Mic
  SpatialProfile.REFERENCE -> Icons.Outlined.Piano
  SpatialProfile.BINAURAL_HRTF -> Icons.Outlined.Headphones
}

internal fun UsbState.spatialStatus(effects: Effects): SpatialStatus =
  effects.spatialStatus(output?.rate ?: 0, output?.let { Integer.bitCount(it.mask) } ?: 0,
    confirmedHeadphones || headphoneRoute(routed?.type), hrtfBudget, bypass)

@Composable
internal fun SpatialNotice(usb: UsbState, effects: Effects) {
  val status = usb.spatialStatus(effects)
  val message = when (status) {
    SpatialStatus.BYPASS -> R.string.spatial_bypass
    SpatialStatus.HEADPHONES -> if (needsHeadphoneConfirmation(usb.routed?.type))
      R.string.spatial_confirm_needed else R.string.spatial_headphones
    SpatialStatus.RATE -> R.string.spatial_rate
    SpatialStatus.STEREO_ONLY -> R.string.spatial_stereo
    SpatialStatus.BUDGET -> R.string.spatial_budget
    SpatialStatus.WAITING -> R.string.audio_wait
    SpatialStatus.OFF -> if (effects.spatial != SpatialProfile.OFF) R.string.spatial_zero else return
    SpatialStatus.ACTIVE -> {
      if (usb.activeSpatial != effects.spatial || usb.activeIntensity != effects.intensity ||
          usb.layers and DspLayer.SPATIAL == 0) R.string.spatial_pending
      else {
        Text(stringResource(R.string.spatial_active, stringResource(usb.activeSpatial.title), usb.activeIntensity),
          style = MaterialTheme.typography.labelLarge)
        if (usb.activeSpatial != SpatialProfile.BINAURAL_HRTF || effects.crossfeed == Crossfeed.OFF) return
        R.string.spatial_cross
      }
    }
  }
  Text(stringResource(message), style = MaterialTheme.typography.bodySmall,
    color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
internal fun SpatialSettings(state: AppState, usb: UsbState) {
  val effects by AudioTools.effects.collectAsState()
  val prefs = state.app.prefs
  val colors = MaterialTheme.colorScheme
  var intensity by remember(effects.intensity) { mutableFloatStateOf(effects.intensity.toFloat()) }
  Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    if (effects.spatial != SpatialProfile.OFF) {
      val label = stringResource(R.string.spatial_intensity)
      Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
        Text(stringResource(R.string.spatial_percent, intensity.roundToInt()), color = colors.primary)
      }
      Slider(intensity, { intensity = it }, Modifier.semantics { contentDescription = label },
        valueRange = 0f..100f, onValueChangeFinished = {
          AudioTools.update(prefs, AudioTools.effects.value.copy(intensity = intensity.roundToInt()))
        })
    }
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      SpatialProfile.entries.forEach { profile ->
        val selected = effects.spatial == profile
        Surface(modifier = Modifier.fillMaxWidth(), shape = MaterialTheme.shapes.large,
          color = if (selected) colors.primaryContainer else colors.surfaceContainer,
          border = if (selected) BorderStroke(2.dp, colors.primary) else null) {
          Column {
            Row(Modifier.selectable(selected, role = Role.RadioButton) {
              AudioTools.update(prefs, AudioTools.effects.value.copy(spatial = profile))
            }.padding(14.dp), verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(12.dp)) {
              Icon(profile.icon, null)
              Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(stringResource(profile.title), style = MaterialTheme.typography.titleMedium)
                Text(stringResource(profile.description), style = MaterialTheme.typography.bodySmall)
              }
              if (selected) Icon(Icons.Outlined.CheckCircle, null)
            }
            if (selected && profile != SpatialProfile.OFF) {
              Column(Modifier.padding(start = 14.dp, end = 14.dp, bottom = 12.dp)) {
                SpatialNotice(usb, effects)
                if (profile == SpatialProfile.BINAURAL_HRTF && needsHeadphoneConfirmation(usb.routed?.type)) {
                  Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.spatial_confirm), Modifier.weight(1f))
                    Switch(usb.confirmedHeadphones, state.app.usbAudio::confirmHeadphones)
                  }
                }
              }
            }
          }
        }
      }
    }
    Text(stringResource(R.string.spatial_measurement), style = MaterialTheme.typography.bodySmall,
      color = colors.onSurfaceVariant)
  }
}

@Composable
internal fun SpatialResponse(rate: Int, effects: Effects) {
  var expanded by remember { mutableStateOf(false) }
  TextButton({ expanded = !expanded }) {
    Text(stringResource(if (expanded) R.string.spatial_hide else R.string.spatial_response))
  }
  if (!expanded) return
  val ears = effects.spatial == SpatialProfile.BINAURAL_HRTF
  val points = remember(rate, effects.spatial, effects.intensity) { spatialResponse(rate, effects) }
  val colors = MaterialTheme.colorScheme
  Text(stringResource(if (ears) R.string.spatial_ears else R.string.spatial_ms),
    style = MaterialTheme.typography.bodySmall)
  Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    AudioEq.FREQS.forEachIndexed { i, hz ->
      if (hz < rate / 2) Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(rateLabel(hz.toInt()), style = MaterialTheme.typography.labelSmall)
        for (j in 0..1) Text("%+.1f".format(points[2 * i + j]),
          style = MaterialTheme.typography.bodySmall, color = if (j == 0) colors.primary else colors.tertiary)
      }
    }
  }
}
