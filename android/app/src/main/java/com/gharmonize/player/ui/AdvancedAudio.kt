package com.gharmonize.player.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Info
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.media3.common.util.UnstableApi
import com.gharmonize.player.R
import com.gharmonize.player.playback.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.*

@Composable
internal fun SignalPath(state: AppState, usb: UsbState, graphic: AudioEq.Params, preset: String) {
  var show by rememberSaveable { mutableStateOf(false) }
  var showInfo by remember { mutableStateOf(false) }
  val controller = state.app.usbAudio
  val device = usb.device ?: usb.routed
  Column(Modifier.padding(horizontal = 16.dp)) {
    if (device != null && usb.profileKey.isNotEmpty()) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Text(stringResource(R.string.audio_remember), Modifier.weight(1f))
        Switch(usb.remembered, { controller.remember(it) })
      }
    }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      TextButton({ show = !show }) {
        Text(stringResource(if (show) R.string.audio_hide_path else R.string.audio_path))
      }
      Spacer(Modifier.weight(1f))
      IconButton({ showInfo = true }) {
        Icon(Icons.Outlined.Info, stringResource(R.string.audio_path_info))
      }
    }
    if (showInfo) AlertDialog(
      onDismissRequest = { showInfo = false },
      title = { Text(stringResource(R.string.audio_path_info)) },
      text = { Text(stringResource(R.string.audio_uncertain)) },
      confirmButton = { TextButton({ showInfo = false }) { Text(stringResource(R.string.close)) } },
    )
    if (show) {
      LaunchedEffect(usb.device?.id) { controller.refreshRoute() }
      val source = usb.source
      val profile by AutoEq.selected.collectAsState()
      val effects by AudioTools.effects.collectAsState()
      val pcm = usb.output
      val layers = mutableListOf<String>()
      if (!usb.bypass && pcm != null && usb.layers != 0) {
        if (usb.activeSpatial != SpatialProfile.OFF)
          layers += stringResource(R.string.spatial_title) + " · " + stringResource(usb.activeSpatial.title)
        if (usb.layers and DspLayer.CROSS != 0) layers += "Crossfeed"
        if (usb.layers and DspLayer.REPLAY != 0)
          source.tags.gain(effects.replay)?.let { layers += "ReplayGain %+.1f dB".format(it) }
        if (usb.layers and DspLayer.AUTO != 0) profile?.let { layers += "AutoEQ · ${it.model}" }
        if (usb.layers and DspLayer.PEQ != 0) layers += "PEQ"
        if (usb.layers and DspLayer.GRAPHIC != 0) layers += "EQ · " + stringResource(eqPresetLabel(preset))
      }
      val codec = when (source.codec) {
        "mpeg" -> "MP3"
        "mp4a-latm" -> "AAC"
        "raw" -> "PCM"
        else -> source.codec.uppercase().ifBlank { null }
      }
      val channels = when (source.channels) {
        1 -> "Mono"
        2 -> "Stereo"
        else -> source.channels.takeIf { it > 0 }?.let { stringResource(R.string.audio_channels, it) }
      }
      val bitrate = source.bitrate.takeIf { it > 0 }?.let {
        val value = (it / 1000.0).roundToInt()
        if (source.peakOnly) stringResource(R.string.audio_peak_rate, value) else "$value kbps"
      }
      val input = listOfNotNull(codec, bitrate, source.rate.takeIf { it > 0 }?.let(::rateLabel),
        source.encoding.takeIf { it > 0 }?.let(::encodingLabel), channels).distinct().joinToString(" · ")
      val actual = usb.routed
      val preferred = usb.device
      Card(Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Small(stringResource(R.string.audio_source))
          Text(input.ifBlank { stringResource(R.string.audio_wait) })
          Small("↓  Media3 / ExoPlayer")
          Small("↓  " + stringResource(R.string.audio_track))
          Text(if (pcm == null) stringResource(R.string.audio_wait) else "${rateLabel(pcm.rate)} · ${encodingLabel(pcm.encoding)}")
          if (layers.isEmpty()) Small(stringResource(R.string.audio_dry))
          else {
            layers.forEach { Text("↓  $it") }
            LimiterLevel(controller)
          }
          if (pcm != null && source.rate > 0 && source.rate != pcm.rate) Small(stringResource(R.string.audio_resampled))
          Small(if (usb.exclusive == Exclusive.ACTIVE) "↓  AAudio Exclusive" else "↓  Android AudioTrack")
          when {
            actual != null -> {
              Text(actual.productName.toString())
              if (preferred != null && preferred.id != actual.id) Small(stringResource(R.string.audio_route_mismatch))
            }
            preferred != null -> Text(stringResource(R.string.audio_preferred, preferred.productName.toString()))
            else -> Small(stringResource(R.string.audio_route_wait))
          }
        }
      }
    }
  }
}

@Composable
private fun LimiterLevel(controller: UsbAudio) {
  DisposableEffect(controller) {
    controller.stream.metering = true
    onDispose { controller.stream.metering = false }
  }
  val level by controller.limiter.collectAsState()
  Small(stringResource(R.string.audio_limiter, level / 10.0))
}

@Composable
private fun Small(text: String) {
  Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AdvancedAudio(state: AppState, usb: UsbState, graphic: AudioEq.Params) {
  val prefs = state.app.prefs
  val effects by AudioTools.effects.collectAsState()
  val auto by AutoEq.selected.collectAsState()
  val peq = effects.parametric
  var edit by remember { mutableIntStateOf(-1) }
  fun save(next: Effects) = AudioTools.update(prefs, next)
  fun replace(filters: List<EqFilter>, db: Double = peq?.preampDb ?: 0.0) {
    val next = if (filters.isEmpty()) null else HeadphoneProfile("PEQ", "Manual", db, filters)
    save(effects.copy(parametric = next, peqEnabled = true))
  }

  Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    val rate = usb.output?.rate?.takeIf { it > 0 } ?: 48000
    val stereo = usb.output?.let { Integer.bitCount(it.mask) == 2 } ?: true
    val binaural = usb.activeSpatial == SpatialProfile.BINAURAL_HRTF
    val crossfeedHz = usb.activeSpatial.crossfeedHz(usb.activeIntensity)
    ResponseCurve(rate, graphic, auto, effects, stereo && !binaural, crossfeedHz)
    if (effects.spatial != SpatialProfile.OFF) Small(stringResource(R.string.spatial_curve))
    if (usb.activeSpatial == effects.spatial && usb.spatialStatus(effects) == SpatialStatus.ACTIVE)
      SpatialResponse(rate, effects)
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Text(stringResource(R.string.peq_title), style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
      Switch(checked = peq != null && effects.peqEnabled, enabled = peq != null,
        onCheckedChange = { save(effects.copy(peqEnabled = it)) })
    }
    Small(stringResource(R.string.peq_hint))
    if (peq != null && effects.peqEnabled) {
      var db by remember(peq) { mutableFloatStateOf(peq.preampDb.toFloat()) }
      Text(stringResource(R.string.eq_preamp, "%.1f".format(db)))
      Slider(db, { db = (it * 10).roundToInt() / 10f }, valueRange = -48f..12f,
        onValueChangeFinished = { replace(peq.filters, db.toDouble()) })
      peq.filters.forEachIndexed { i, filter ->
        OutlinedButton({ edit = i }, Modifier.fillMaxWidth()) {
          Text("${filter.type}   %.1f Hz   %+.1f dB   Q %.2f".format(filter.hz, filter.db, filter.q))
        }
      }
    }
    Row {
      val count = peq?.filters?.size ?: 0
      TextButton({ edit = count }, enabled = count < HeadphoneProfile.MAX_FILTERS && (peq == null || effects.peqEnabled)) { Text(stringResource(R.string.peq_add)) }
      if (peq != null) TextButton({ replace(emptyList()) }) { Text(stringResource(R.string.peq_clear)) }
    }
    ProfileDocuments(usb.profileKey, peq ?: auto) { next ->
      save(AudioTools.effects.value.copy(parametric = next, peqEnabled = true))
    }
    HorizontalDivider()
    Text("ReplayGain", style = MaterialTheme.typography.titleMedium)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      ReplayMode.entries.forEach { mode ->
        FilterChip(effects.replay == mode, { save(effects.copy(replay = mode)) }, {
          Text(stringResource(when (mode) {
            ReplayMode.OFF -> R.string.eq_off
            ReplayMode.TRACK -> R.string.replay_track
            ReplayMode.ALBUM -> R.string.replay_album
          }))
        })
      }
    }
    if (effects.replay != ReplayMode.OFF) {
      val gain = usb.source.tags.gain(effects.replay)
      Small(if (gain == null) stringResource(R.string.replay_missing) else "ReplayGain · %+.1f dB".format(gain))
    }
    Small(stringResource(R.string.replay_help))
    HorizontalDivider()
    Text("Crossfeed", style = MaterialTheme.typography.titleMedium)
    Small(stringResource(when {
      effects.crossfeed == Crossfeed.OFF -> R.string.eq_off
      binaural -> R.string.spatial_cross
      usb.output == null -> R.string.audio_wait
      !stereo -> R.string.spatial_cross_stereo
      crossfeedHz < 700 -> R.string.spatial_cross_bass
      else -> R.string.crossfeed_hint
    }))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      Crossfeed.entries.forEach { level ->
        FilterChip(effects.crossfeed == level, { save(effects.copy(crossfeed = level)) }, {
          Text(stringResource(when (level) {
            Crossfeed.OFF -> R.string.eq_off
            Crossfeed.LIGHT -> R.string.cross_light
            Crossfeed.MEDIUM -> R.string.cross_medium
            Crossfeed.STRONG -> R.string.cross_strong
          }))
        })
      }
    }
  }
  if (edit >= 0) {
    FilterDialog(peq?.filters?.getOrNull(edit), { edit = -1 }) { next ->
      val filters = peq?.filters.orEmpty().toMutableList()
      if (next == null) filters.removeAt(edit) else if (edit == filters.size) filters.add(next) else filters[edit] = next
      replace(filters)
      edit = -1
    }
  }
}

@Composable
private fun FilterDialog(original: EqFilter?, close: () -> Unit, apply: (EqFilter?) -> Unit) {
  val initial = original ?: EqFilter(FilterType.PK, 1000.0, 0.0, 1.0)
  var type by remember { mutableStateOf(initial.type) }
  var hz by remember { mutableStateOf(initial.hz.toString()) }
  var db by remember { mutableStateOf(initial.db.toString()) }
  var q by remember { mutableStateOf(initial.q.toString()) }
  fun number(s: String) = s.replace(',', '.').toDoubleOrNull()
  val valid = number(hz)?.let { it in 1.0..96000.0 } == true && number(db)?.let { it in -24.0..24.0 } == true &&
    number(q)?.let { it in 0.1..30.0 } == true
  AlertDialog(onDismissRequest = close, title = { Text(stringResource(R.string.peq_filter)) }, text = {
    Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
      Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        FilterType.entries.forEach { t -> FilterChip(type == t, { type = t }, { Text(t.name) }) }
      }
      Small(stringResource(R.string.peq_types))
      OutlinedTextField(hz, { hz = it.take(12) }, label = { Text("Hz · 1 – 96000") }, singleLine = true)
      OutlinedTextField(db, { db = it.take(10) }, label = { Text("dB · −24 – +24") }, singleLine = true)
      OutlinedTextField(q, { q = it.take(10) }, label = { Text("Q · 0.1 – 30") }, singleLine = true)
      if (original != null) TextButton({ apply(null) }) { Text(stringResource(R.string.remove)) }
    }
  }, confirmButton = {
    TextButton({ apply(EqFilter(type, number(hz)!!, number(db)!!, number(q)!!)) }, enabled = valid) {
      Text(stringResource(R.string.peq_apply))
    }
  }, dismissButton = { TextButton(close) { Text(stringResource(R.string.cancel)) } })
}

@androidx.annotation.OptIn(UnstableApi::class)
@Composable
private fun ResponseCurve(rate: Int, graphic: AudioEq.Params, auto: HeadphoneProfile?, effects: Effects, stereo: Boolean, crossfeedHz: Int) {
  val points = remember(rate, graphic, auto, effects.activePeq) { EqualizerProcessor.curve(rate, graphic, auto, effects) }
  val direct = remember(points, stereo, effects.crossfeed, crossfeedHz) {
    if (stereo && effects.crossfeed != Crossfeed.OFF)
      EqualizerProcessor.curve(rate, graphic, auto, effects, includeCrossfeed = true, crossfeedHz = crossfeedHz) else null
  }
  val peak = max(points.maxOf { abs(it) }, direct?.maxOf { abs(it) } ?: 0f)
  val scale = max(12f, ceil(peak / 6f) * 6)
  val color = MaterialTheme.colorScheme.primary
  val line = MaterialTheme.colorScheme.outlineVariant
  val second = MaterialTheme.colorScheme.tertiary
  Small(stringResource(R.string.peq_curve, rateLabel(rate)))
  Row(Modifier.fillMaxWidth()) {
    Column(Modifier.width(42.dp).height(134.dp), verticalArrangement = Arrangement.SpaceBetween) {
      for (i in 2 downTo -2) {
        val db = (scale * i / 2).roundToInt()
        Small(if (db > 0) "+$db" else "$db")
      }
    }
    Column(Modifier.weight(1f)) {
      Canvas(Modifier.fillMaxWidth().height(134.dp).padding(vertical = 9.dp)) {
        val mid = size.height / 2
        for (i in 0..4) {
          val y = i * mid / 2
          drawLine(line, Offset(0f, y), Offset(size.width, y), if (i == 2) 2.dp.toPx() else 1.dp.toPx())
        }
        fun pathOf(values: FloatArray) = Path().apply {
          values.forEachIndexed { i, value ->
            val x = i * size.width / values.lastIndex
            val y = mid - mid * value / scale
            if (i == 0) moveTo(x, y) else lineTo(x, y)
          }
        }
        drawPath(pathOf(points), color, style = Stroke(width = 2.dp.toPx()))
        if (direct != null) drawPath(pathOf(direct), second, style = Stroke(width = 1.5.dp.toPx(),
          pathEffect = androidx.compose.ui.graphics.PathEffect.dashPathEffect(floatArrayOf(9.dp.toPx(), 4.dp.toPx()))))
      }
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        val top = min(20000.0, rate * 0.499)
        repeat(4) { Small(rateLabel((20 * (top / 20).pow(it / 3.0)).roundToInt())) }
      }
    }
  }
  if (direct != null) Small(stringResource(R.string.audio_cross_curve))
}

@Composable
private fun ProfileDocuments(outputKey: String, export: HeadphoneProfile?, apply: (HeadphoneProfile) -> Unit) {
  val resolver = LocalContext.current.contentResolver
  val scope = rememberCoroutineScope()
  var status by remember { mutableIntStateOf(0) }
  var pending by remember { mutableStateOf<HeadphoneProfile?>(null) }
  var contents by rememberSaveable { mutableStateOf("") }
  var origin by rememberSaveable { mutableStateOf("") }
  val open = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
    if (uri == null || origin != outputKey) return@rememberLauncherForActivityResult
    scope.launch {
      pending = withContext(Dispatchers.IO) {
        runCatching {
          val stream = requireNotNull(resolver.openInputStream(uri))
          val text = stream.bufferedReader().use { reader ->
            val chars = CharArray(ProfileFile.LIMIT + 1)
            var length = 0
            while (length < chars.size) {
              val count = reader.read(chars, length, chars.size - length)
              if (count <= 0) break
              length += count
            }
            require(length <= ProfileFile.LIMIT)
            String(chars, 0, length)
          }
          ProfileFile.read(text)
        }.getOrNull()
      }
      status = if (pending == null) R.string.peq_error else 0
    }
  }
  val create = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("*/*")) { uri: Uri? ->
    if (uri == null || contents.isEmpty()) return@rememberLauncherForActivityResult
    val text = contents
    scope.launch {
      val ok = withContext(Dispatchers.IO) {
        runCatching { requireNotNull(resolver.openOutputStream(uri, "wt")).bufferedWriter().use { it.write(text) } }.isSuccess
      }
      status = if (ok) R.string.peq_saved else R.string.peq_write_error
    }
  }
  if (export != null) Small(stringResource(R.string.peq_files))
  TextButton({ origin = outputKey; open.launch(arrayOf("text/*", "application/csv", "application/octet-stream")) }) {
    Text(stringResource(R.string.peq_import))
  }
  if (export != null) Row {
    listOf("txt", "csv").forEach { extension ->
      TextButton({
        contents = ProfileFile.write(export, extension == "csv")
        create.launch("Gharmonize.$extension")
      }) { Text(stringResource(R.string.peq_export, extension.uppercase())) }
    }
  }
  if (status != 0) Small(stringResource(status))
  pending?.let { profile ->
    AlertDialog(onDismissRequest = { pending = null }, title = { Text(stringResource(R.string.peq_import)) },
      text = { Text(stringResource(R.string.peq_confirm, profile.filters.size, profile.preampDb)) },
      confirmButton = { TextButton({ apply(profile); pending = null }) { Text(stringResource(R.string.peq_apply)) } },
      dismissButton = { TextButton({ pending = null }) { Text(stringResource(R.string.cancel)) } })
  }
}
