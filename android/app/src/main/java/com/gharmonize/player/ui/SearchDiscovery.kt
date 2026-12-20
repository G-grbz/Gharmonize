package com.gharmonize.player.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.gharmonize.player.R
import com.gharmonize.player.data.mapObjects
import com.gharmonize.player.data.parseOnline
import com.gharmonize.player.data.parseTrack
import org.json.JSONObject

internal class SearchBrowseState(
  val section: String,
  val data: LoadState<JSONObject>,
  val select: (String) -> Unit,
)

// Keep the selected shelf and its request alive when the history scrolls into view.
@Composable
internal fun rememberSearchDiscovery(state: AppState, lang: String): SearchBrowseState {
  var section by rememberSaveable { mutableStateOf("new") }
  val cache = remember(lang) { mutableMapOf<String, JSONObject>() }
  val selected = section
  val data = rememberLoad(selected, lang) {
    cache[selected] ?: state.api.searchShelf(selected, lang).also { cache[selected] = it }
  }
  return SearchBrowseState(section, data) { section = it }
}

@Composable
internal fun SearchDiscovery(state: AppState, browse: SearchBrowseState) {
  val colors = MaterialTheme.colorScheme
  val shape = MaterialTheme.shapes.large
  Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp).height(IntrinsicSize.Min).selectableGroup(),
    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    for (key in listOf("new", "popular", "categories")) {
      val selected = browse.section == key
      val accent = when (key) {
        "new" -> colors.primary
        "popular" -> colors.secondary
        else -> colors.tertiary
      }
      val icon = when (key) {
        "new" -> FluentIcons.AutoAwesome
        "popular" -> FluentIcons.BarChart
        else -> FluentIcons.FavoriteBorder
      }
      val label = when (key) {
        "new" -> R.string.browse_new
        "popular" -> R.string.browse_popular
        else -> R.string.browse_categories
      }
      Column(Modifier.weight(1f).fillMaxHeight().heightIn(min = 104.dp).clip(shape)
        .background(colors.surfaceContainer)
        .background(Brush.linearGradient(listOf(accent.copy(alpha = if (selected) .22f else .1f), accent.copy(alpha = .02f))))
        .drawBehind {
          val center = Offset(size.width - 8.dp.toPx(), 6.dp.toPx())
          for (i in 1..4) drawCircle(accent.copy(alpha = .14f), (i * 9).dp.toPx(), center, style = Stroke(1.dp.toPx()))
        }
        .then(if (selected) Modifier.border(1.5.dp, accent, shape) else Modifier)
        .selectable(selected, role = Role.Tab) { browse.select(key) }.padding(12.dp),
        verticalArrangement = Arrangement.SpaceBetween) {
        Icon(icon, null, Modifier.size(23.dp), tint = accent)
        Text(stringResource(label), Modifier.padding(top = 8.dp), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Bold)
      }
    }
  }
  val data = browse.data
  val result = data.value
  when {
    result == null -> if (data.error != null) ErrorBox(state.errorText(data.error), data.reload) else Loading()
    browse.section == "categories" -> Categories(state, result)
    result.optString("source") == "library" -> {
      val tracks = remember(result) { result.optJSONArray("items").mapObjects(::parseTrack) }
      val title = if (browse.section == "new") R.string.shelf_newTracks else R.string.shelf_allTimeTop
      if (tracks.isEmpty()) EmptyText(stringResource(R.string.browse_empty))
      else ShelfRow(stringResource(title), tracks) { i, _ -> TrackCard(state, tracks, i) }
    }
    else -> {
      val title = if (browse.section == "new") R.string.browse_new_music else R.string.browse_top_songs
      OnlineShelf(state, result, stringResource(title))
    }
  }
}

@Composable
private fun OnlineShelf(state: AppState, result: JSONObject, title: String) {
  val items = remember(result) { result.optJSONArray("items").mapObjects(::parseOnline) }
  if (items.isEmpty()) EmptyText(stringResource(R.string.browse_empty))
  else ShelfRow(title, items) { i, _ -> OnlineCard(state, items, i) }
}

@Composable
private fun Categories(state: AppState, result: JSONObject) {
  val moods = remember(result) {
    val list = result.optJSONArray("moods") ?: return@remember emptyList<String>()
    List(list.length()) { list.optString(it) }
  }
  val genres = remember(result) { result.optJSONArray("genres").mapObjects { it.optString("name") } }
  var mood by rememberSaveable { mutableStateOf<String?>(null) }
  var genre by rememberSaveable { mutableStateOf<String?>(null) }
  if (moods.isEmpty() && genres.isEmpty()) EmptyText(stringResource(R.string.browse_empty))
  if (moods.isNotEmpty()) {
    SectionTitle(stringResource(R.string.home_moods))
    LazyRow(contentPadding = PaddingValues(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      items(moods) { value ->
        FilterChip(mood == value, onClick = { genre = null; mood = value }, label = { Text(moodName(value)) })
      }
    }
  }
  if (genres.isNotEmpty()) {
    SectionTitle(stringResource(R.string.shelf_genres))
    LazyRow(contentPadding = PaddingValues(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      items(genres) { value ->
        FilterChip(genre == value, onClick = { mood = null; genre = value }, label = { Text(value) })
      }
    }
  }
  mood?.let { value ->
    val lang = java.util.Locale.getDefault().language
    val data = rememberLoad(value, lang) { state.api.mood(value, lang) }
    if (data.value != null) OnlineShelf(state, data.value, moodName(value))
    else if (data.error != null) ErrorBox(state.errorText(data.error), data.reload) else Loading()
  }
  genre?.let { value ->
    val data = rememberLoad(value) { state.api.autoplayGenreTracks(value) }
    if (data.value != null) ShelfRow(value, data.value) { i, _ -> TrackCard(state, data.value, i) }
    else if (data.error != null) ErrorBox(state.errorText(data.error), data.reload) else Loading()
  }
}
