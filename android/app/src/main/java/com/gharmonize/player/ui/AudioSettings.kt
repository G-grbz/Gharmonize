package com.gharmonize.player.ui

import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.os.Build
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.gharmonize.player.R
import com.gharmonize.player.playback.AudioEq
import com.gharmonize.player.playback.AudioTools
import com.gharmonize.player.playback.SpatialProfile
import com.gharmonize.player.playback.Crossfeed
import com.gharmonize.player.playback.ReplayMode
import com.gharmonize.player.playback.UsbPlaybackCaps
import com.gharmonize.player.playback.UsbProbe
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.launch
import java.text.NumberFormat
import com.gharmonize.player.playback.Exclusive
import com.gharmonize.player.playback.AutoEq
import com.gharmonize.player.playback.UsbState

@Composable
internal fun audioSummary(state: AppState): String {
  val usb by state.app.usbAudio.state.collectAsState()
  val profile by AutoEq.selected.collectAsState()
  val effects by AudioTools.effects.collectAsState()
  if (usb.exclusive == Exclusive.ACTIVE) return "USB · Exclusive"
  if (usb.bypass) return stringResource(R.string.usb_bypass_short)
  if (usb.activeSpatial != SpatialProfile.OFF) return "DSP · " + stringResource(usb.activeSpatial.title)
  if (profile == null && !AudioEq.params.enabled &&
    (effects.activePeq != null || effects.crossfeed != Crossfeed.OFF || effects.replay != ReplayMode.OFF)) return "DSP"
  val graphic = if (AudioEq.params.enabled) stringResource(eqPresetLabel(AudioEq.preset)) else null
  if (profile == null && graphic != null) return stringResource(R.string.now_playing_eq, graphic)
  return listOfNotNull(profile?.let { "AutoEQ · ${it.model}" }, graphic).joinToString(" + ")
}

@Composable
internal fun AudioSettings(state: AppState, usb: UsbState, graphic: AudioEq.Params, preset: String) {
  val controller = state.app.usbAudio
  val device = usb.device
  var details by rememberSaveable(device?.id) { mutableStateOf(false) }
  Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
    Text(stringResource(R.string.usb_output), style = MaterialTheme.typography.titleMedium)
    if (device == null) {
      Hint(stringResource(R.string.usb_none))
    } else {
      usb.devices.forEach { dac ->
        val type = if (dac.type == AudioDeviceInfo.TYPE_USB_HEADSET) R.string.usb_headset else R.string.usb_device
        val name = "${dac.productName} · ${stringResource(type)}"
        if (usb.devices.size == 1) Hint(name)
        else FilterChip(selected = dac.id == device.id, onClick = { controller.route(dac) },
          label = { Text("$name #${dac.id}") })
      }
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FilterChip(selected = !usb.bypass, onClick = { controller.setBypass(false) }, label = { Text("DSP") })
        FilterChip(selected = usb.bypass, onClick = { controller.setBypass(true) }, label = { Text("Bit-Perfect") })
      }
      if (usb.exclusive != Exclusive.ACTIVE && usb.exclusive != Exclusive.REQUESTED) Hint(stringResource(when {
        !usb.bypass -> R.string.usb_dsp
        Build.VERSION.SDK_INT < 34 -> R.string.usb_legacy
        usb.output == null -> R.string.usb_waiting
        usb.mixerAccepted -> R.string.usb_accepted
        else -> R.string.usb_fallback
      }))
      if (usb.bypass) {
        val requested = usb.exclusive == Exclusive.ACTIVE || usb.exclusive == Exclusive.REQUESTED
        FilterChip(requested, { controller.exclusive(!requested) }, { Text("USB Exclusive · AAudio") })
        Hint(stringResource(when (usb.exclusive) {
          Exclusive.OFF -> R.string.direct_hint
          Exclusive.REQUESTED -> R.string.direct_pending
          Exclusive.ACTIVE -> R.string.direct_active
          Exclusive.UNAVAILABLE -> R.string.direct_failed
        }))
      }
      usb.output?.let { Hint(stringResource(R.string.usb_pcm, rateLabel(it.rate), encodingLabel(it.encoding))) }
      TextButton(onClick = { details = !details }) {
        Text(stringResource(if (details) R.string.usb_collapse else R.string.usb_details))
      }
      if (details) androidx.compose.runtime.key(device.id) { DeviceDetails(device) }
    }
  }
  SignalPath(state, usb, graphic, preset)
  HorizontalDivider()
  if (usb.bypass) {
    val effects by AudioTools.effects.collectAsState()
    if (effects.spatial != SpatialProfile.OFF) Column(Modifier.padding(16.dp)) { SpatialNotice(usb, effects) }
    SettingItem(stringResource(R.string.usb_paused), stringResource(R.string.usb_resume)) { controller.setBypass(false) }
  } else {
    HeadphonePicker(state)
    HorizontalDivider()
  }
}

internal fun rateLabel(rate: Int): String = if (rate < 1000) "$rate Hz"
  else "${NumberFormat.getNumberInstance().format(rate / 1000.0)} kHz"

@Composable
private fun DeviceDetails(device: AudioDeviceInfo) {
  val scope = rememberCoroutineScope()
  val context = LocalContext.current.applicationContext
  var caps by remember { mutableStateOf<UsbPlaybackCaps?>(null) }
  var reading by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  val unknown = stringResource(R.string.usb_unknown)
  val androidRates = remember(device) { device.sampleRates.distinct().sorted().joinToString { rateLabel(it) } }
  val androidFormats = remember(device) { device.encodings.distinct().joinToString { encodingLabel(it) } }
  Text(stringResource(R.string.usb_android), style = MaterialTheme.typography.titleSmall)
  Hint(androidRates.ifEmpty { unknown })
  Hint(androidFormats.ifEmpty { unknown })
  Text(stringResource(R.string.usb_hardware), style = MaterialTheme.typography.titleSmall,
    modifier = Modifier.padding(top = 8.dp))
  val info = caps
  if (info != null) {
    Hint(info.rates.joinToString { rateLabel(it) }.ifEmpty { stringResource(R.string.usb_clock_unknown) })
    Hint((info.bits.map { "PCM $it-bit" } + info.floatBits.map { "Float $it-bit" }).joinToString())
  } else {
    Hint(stringResource(if (failed) R.string.usb_probe_failed else R.string.usb_probe_hint))
    TextButton(enabled = !reading, onClick = {
      reading = true
      scope.launch {
        try {
          caps = UsbProbe.read(context, device)
          failed = caps == null
        } catch (e: kotlinx.coroutines.CancellationException) {
          throw e
        } catch (_: Exception) {
          failed = true
        } finally {
          reading = false
        }
      }
    }) { Text(stringResource(if (reading) R.string.usb_reading else R.string.usb_probe)) }
  }
}

internal fun encodingLabel(value: Int) = when (value) {
  AudioFormat.ENCODING_PCM_8BIT -> "PCM 8-bit"
  AudioFormat.ENCODING_PCM_16BIT -> "PCM 16-bit"
  AudioFormat.ENCODING_PCM_24BIT_PACKED -> "PCM 24-bit"
  AudioFormat.ENCODING_PCM_32BIT -> "PCM 32-bit"
  AudioFormat.ENCODING_PCM_FLOAT -> "PCM Float 32-bit"
  AudioFormat.ENCODING_AC3 -> "AC-3"
  AudioFormat.ENCODING_E_AC3 -> "E-AC-3"
  AudioFormat.ENCODING_DTS -> "DTS"
  else -> "Android #$value"
}

@Composable
private fun Hint(value: String) {
  Text(value, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

private fun searchKey(text: String) = text.lowercase().filter { it.isLetterOrDigit() }

@Composable
private fun HeadphonePicker(state: AppState) {
  val selected by AutoEq.selected.collectAsState()
  val prefs = state.app.prefs
  var open by rememberSaveable { mutableStateOf(false) }
  Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
    Column(Modifier.weight(1f)) {
      SettingItem(stringResource(R.string.autoeq_title),
        selected?.let { "${it.model} · ${it.source}" } ?: stringResource(R.string.autoeq_search),
        selected?.let { stringResource(R.string.autoeq_applied, it.preampDb, it.filters.size) }
          ?: stringResource(R.string.autoeq_hint)) { open = true }
    }
    if (selected != null) TextButton(onClick = { AutoEq.select(prefs, null) }) { Text(stringResource(R.string.remove)) }
  }
  if (!open) return
  var query by rememberSaveable { mutableStateOf("") }
  val matches = remember(query) {
    val key = searchKey(query)
    AutoEq.profiles.filter { searchKey(it.id).contains(key) }
  }
  AlertDialog(
    onDismissRequest = { open = false },
    title = { Text(stringResource(R.string.autoeq_title)) },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(query, { query = it }, label = { Text(stringResource(R.string.autoeq_search)) },
          singleLine = true, modifier = Modifier.fillMaxWidth())
        Hint(stringResource(if (matches.isEmpty()) R.string.autoeq_empty else R.string.autoeq_pick))
        LazyColumn(Modifier.heightIn(max = 360.dp)) {
          items(matches, key = { it.id }) { profile ->
            Column(Modifier.fillMaxWidth().clickable {
              AutoEq.select(prefs, profile)
              open = false
            }.padding(vertical = 12.dp)) {
              Text(profile.model, style = MaterialTheme.typography.titleSmall,
                color = if (profile == selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
              Hint("${profile.source} · ${profile.preampDb} dB")
            }
            HorizontalDivider()
          }
        }
      }
    },
    confirmButton = { TextButton(onClick = { open = false }) { Text(stringResource(R.string.close)) } },
  )
}
