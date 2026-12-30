package com.gharmonize.player.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.gharmonize.player.R
import com.gharmonize.player.data.CastDevice
import kotlinx.coroutines.launch

/** Where the music plays: on this phone, or on a speaker / TV of the home network. */
@Composable
fun CastDialog(state: AppState, onDismiss: () -> Unit) {
  var round by remember { mutableIntStateOf(0) }
  var devices by remember { mutableStateOf(state.castDevices) }
  var error by remember { mutableStateOf<String?>(null) }
  var busy by remember { mutableStateOf(false) }
  var failed by remember { mutableStateOf(false) }
  val current = state.player.cast
  LaunchedEffect(round) {
    if (round > 0) devices = null
    if (round == 0 || !failed) error = null
    failed = false
    val found = try { state.api.castDevices(fresh = round > 0) } catch (e: kotlinx.coroutines.CancellationException) { throw e } catch (e: Exception) { error = state.errorText(e); emptyList() }
    devices = found
    state.castDevices = found.ifEmpty { null }
  }
  fun choose(action: suspend () -> Unit) {
    if (busy) return
    busy = true
    state.scope.launch {
      try { action(); onDismiss() } catch (e: Exception) { error = state.errorText(e); failed = true; round++ }
      busy = false
    }
  }
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text(stringResource(R.string.cast_title)) },
    text = {
      Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        CastRow(FluentIcons.Phone, stringResource(R.string.cast_here), "", current == null, !busy) { choose { state.player.castHere() } }
        devices?.forEach { d ->
          CastRow(FluentIcons.Speaker, d.name, listOf(d.model, if (d.kind == "cast") "Chromecast" else "DLNA").filter { it.isNotBlank() }.joinToString(" · "), current?.id == d.id, !busy) {
            choose { state.player.castTo(state.api, state.scope, d) }
          }
        }
        if (devices == null) Text(stringResource(R.string.cast_searching), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 8.dp))
        else if (devices!!.isEmpty() && error == null) Text(stringResource(R.string.cast_none), color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (devices == null || busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Text(stringResource(R.string.cast_hint), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 8.dp))
      }
    },
    confirmButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.close)) } },
    dismissButton = { TextButton(enabled = devices != null && !busy, onClick = { round++ }) { Text(stringResource(R.string.cast_search)) } },
  )
}

@Composable
private fun CastRow(icon: ImageVector, name: String, hint: String, active: Boolean, enabled: Boolean, onClick: () -> Unit) {
  Row(Modifier.fillMaxWidth().clickable(enabled = enabled && !active, onClick = onClick).padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
    Icon(icon, null, tint = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(26.dp))
    Spacer(Modifier.width(12.dp))
    Column(Modifier.weight(1f)) {
      Text(name, fontWeight = if (active) FontWeight.Bold else FontWeight.Normal, color = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
      if (hint.isNotEmpty()) Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    if (active) Icon(FluentIcons.Check, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(20.dp))
  }
}
