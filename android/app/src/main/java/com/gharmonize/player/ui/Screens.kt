package com.gharmonize.player.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import com.gharmonize.player.data.SearchHistory
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.AssistChip
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.gharmonize.player.R
import com.gharmonize.player.data.Album
import com.gharmonize.player.data.Artist
import com.gharmonize.player.data.OnlineSearchResult
import com.gharmonize.player.data.ArtistMixes
import com.gharmonize.player.data.OnlineItem
import com.gharmonize.player.data.HomeCache
import com.gharmonize.player.data.Playlist
import com.gharmonize.player.data.SearchResult
import com.gharmonize.player.data.Shelf
import com.gharmonize.player.data.Track
import com.gharmonize.player.data.mapObjects
import com.gharmonize.player.data.parseAlbum
import com.gharmonize.player.data.parseArtist
import com.gharmonize.player.data.parseOnline
import com.gharmonize.player.data.parseTrack
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

class LoadState<T>(val value: T?, val error: Throwable?, val loading: Boolean, val reload: () -> Unit)

/** Loads data for a screen; `reload()` runs it again. */
@Composable
fun <T> rememberLoad(vararg keys: Any?, initial: (() -> T?)? = null, load: suspend () -> T): LoadState<T> {
  // `initial`: something to show right away (e.g. the last answer kept on the phone).
  var value by remember(*keys) { mutableStateOf<T?>(initial?.invoke()) }
  var error by remember(*keys) { mutableStateOf<Throwable?>(null) }
  var loading by remember(*keys) { mutableStateOf(true) }
  var tick by remember(*keys) { mutableIntStateOf(0) }
  LaunchedEffect(*keys, tick) {
    loading = true
    error = null
    try { value = load() } catch (e: Exception) { error = e }
    loading = false
  }
  return LoadState(value, error, loading) { tick++ }
}

// ---- Home ------------------------------------------------------------------------------

private val PERSONAL = Regex("^(new-from-your-artists|missing-|fans-|radio-|genre-)")

private class HomeData(val stats: JSONObject?, val library: List<Shelf>, val shelfKeys: Map<String, String>)

/** /home answer → shelves (also used for the copy kept on the phone). */
private fun parseHome(o: JSONObject): HomeData {
    val keys = mutableMapOf<String, String>()
    val shelves = o.optJSONArray("shelves").mapObjects { s ->
      val kind = s.optString("kind")
      val id = s.optString("id")
      keys[id] = s.optString("title")
      val items = s.optJSONArray("items")
      when (kind) {
        "tracks" -> Shelf(id, s.optString("title"), kind, tracks = items.mapObjects(::parseTrack), vars = s.optJSONObject("titleVars"))
        "albums" -> Shelf(id, s.optString("title"), kind, albums = items.mapObjects(::parseAlbum))
        "artists" -> Shelf(id, s.optString("title"), kind, artists = items.mapObjects(::parseArtist))
        "genres" -> Shelf(id, s.optString("title"), kind, genres = items.mapObjects { it.optString("name") })
        else -> null
      }
    }
    return HomeData(o.optJSONObject("stats"), shelves, keys)
}

@Composable
fun HomeScreen(state: AppState) {
  var showQueue by rememberSaveable { mutableStateOf(false) }
  if (showQueue) QueueSheet(state) { showQueue = false }
  val home = rememberLoad("home", initial = { HomeCache.read(state.app, "home")?.let(::parseHome) }) {
    val o = state.api.home()
    HomeCache.write(state.app, "home", o)
    parseHome(o)
  }
  var discoverRound by rememberSaveable { mutableIntStateOf(0) }
  var discoverPartial by remember { mutableStateOf(false) }
  val discover = rememberLoad("discover", initial = { HomeCache.read(state.app, "discover")?.optJSONArray("shelves").mapObjects { it } }) {
    val o = state.api.discover(Locale.getDefault().language, discoverRound)
    discoverPartial = o.optBoolean("partial")
    HomeCache.write(state.app, "discover", o)
    o.optJSONArray("shelves").mapObjects { it }
  }
  // Some shelves (mixes) are still being fetched on the server: ask again a
  // couple of times; the shelves already shown stay while it reloads.
  var partialRetries by remember { mutableIntStateOf(0) }
  LaunchedEffect(discoverPartial, discover.loading) {
    if (discoverPartial && !discover.loading && partialRetries < 2) {
      delay(8000)
      partialRetries++
      discover.reload()
    }
  }

  var insightsKey by remember { mutableIntStateOf(0) }
  // Loaded here, not inside the list rows: rows are disposed when scrolled
  // away, which would empty them (and shift the page) on the way back.
  val homeMixes = rememberLoad("mixes", insightsKey) { state.api.mixes() }
  val week = rememberLoad("week", insightsKey) { state.api.stats("week") }
  val hasMusic = (home.value?.stats?.optInt("tracks") ?: 0) > 0
  LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
    item {
      Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp, top = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
          Text(greeting(state.me?.displayName ?: ""), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold)
          home.value?.stats?.let { s ->
            if (s.optInt("tracks") > 0) Text(stringResource(R.string.home_stats, s.optInt("tracks"), s.optInt("albums"), s.optInt("artists")),
              style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
          }
        }
        IconButton(onClick = { state.navigate(Route.Notifications) }) {
          androidx.compose.material3.BadgedBox(badge = {
            if (state.unreadNotifications > 0) androidx.compose.material3.Badge { Text(if (state.unreadNotifications > 9) "9+" else "${state.unreadNotifications}") }
          }) { Icon(FluentIcons.Bell, stringResource(R.string.notif_title)) }
        }
        IconButton(onClick = { state.navigate(Route.Stats) }) { Icon(FluentIcons.BarChart, stringResource(R.string.stats_title)) }
        IconButton(onClick = { discoverRound++; partialRetries = 0; home.reload(); discover.reload(); insightsKey++ }) { Icon(FluentIcons.Refresh, stringResource(R.string.refresh)) }
      }
    }
    item {
      Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        AssistChip(onClick = { state.navigate(Route.Playlists) }, label = { Text(stringResource(R.string.playlists)) }, leadingIcon = { Icon(FluentIcons.LibraryMusic, null, Modifier.size(18.dp)) })
        AssistChip(onClick = { showQueue = true }, label = { Text(stringResource(R.string.queue)) }, leadingIcon = { Icon(FluentIcons.QueueMusic, null, Modifier.size(18.dp)) })
      }
    }
    if (home.loading && home.value == null) item { Loading() }
    home.error?.let { e ->
      item { ErrorBox(state.errorText(e)) { home.reload() } }
      // No server: the songs saved on the phone still play.
      item {
        androidx.compose.foundation.layout.Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
          androidx.compose.material3.OutlinedButton(onClick = { state.navigate(Route.Offline) }) {
            Icon(FluentIcons.Download, null); Spacer(Modifier.width(6.dp)); Text(stringResource(R.string.offline_open))
          }
        }
      }
    }
    val lib = home.value?.library.orEmpty()
    val online = discover.value.orEmpty()
    // Online mixes / lists around your artists: shown together under your mixes.
    val onlineMixes = online.filter { it.optString("id").startsWith("mixes-") }
    val personal = online.filter { PERSONAL.containsMatchIn(it.optString("id")) && it !in onlineMixes }
    val global = online.filterNot { PERSONAL.containsMatchIn(it.optString("id")) || it in onlineMixes }
    // Library first, then "for you" online shelves, then both interleaved.
    lib.take(1).forEach { shelf -> item(key = "l-${shelf.id}") { LibraryShelf(state, shelf) } }
    if (hasMusic) item(key = "mixes") { HomeInsights(state, homeMixes.value) }
    onlineMixes.forEach { s -> item(key = "d-${s.optString("id")}") { DiscoverShelf(state, s) } }
    lib.drop(1).take(1).forEach { shelf -> item(key = "l-${shelf.id}") { LibraryShelf(state, shelf) } }
    if (hasMusic) item(key = "teaser") { StatsTeaser(state, week.value) }
    personal.forEach { s -> item(key = "d-${s.optString("id")}") { DiscoverShelf(state, s) } }
    val rest = lib.drop(2)
    for (i in 0 until maxOf(rest.size, global.size)) {
      rest.getOrNull(i)?.let { shelf -> item(key = "l-${shelf.id}") { LibraryShelf(state, shelf) } }
      global.getOrNull(i)?.let { s -> item(key = "d-${s.optString("id")}") { DiscoverShelf(state, s) } }
    }
    if (discover.loading && discover.value == null && home.value != null) item { Loading() }
    if (home.value != null && lib.isEmpty() && online.isEmpty() && !discover.loading) item { EmptyText(stringResource(R.string.home_empty)) }
  }
}

@Composable
private fun greeting(name: String): String {
  val hour = remember { Calendar.getInstance().get(Calendar.HOUR_OF_DAY) }
  val res = when {
    hour < 5 -> R.string.greeting_night
    hour < 12 -> R.string.greeting_morning
    hour < 18 -> R.string.greeting_afternoon
    else -> R.string.greeting_evening
  }
  return stringResource(res, name).trim().trimEnd(',')
}

@Composable
private fun LibraryShelf(state: AppState, shelf: Shelf) {
  val title = shelfTitle(shelf.title, shelf.vars, fallback = shelf.title)
  when (shelf.kind) {
    "tracks" -> ShelfRow(title, shelf.tracks) { i, _ -> TrackCard(state, shelf.tracks, i) }
    "albums" -> ShelfRow(title, shelf.albums) { _, a -> AlbumCard(state, a) }
    "artists" -> ShelfRow(title, shelf.artists) { _, a -> ArtistCard(state, a) }
    "genres" -> if (shelf.genres.isNotEmpty()) {
      SectionTitle(title)
      LazyRow(contentPadding = PaddingValues(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        items(shelf.genres) { g ->
          AssistChip(onClick = {
            state.scope.launch {
              runCatching { state.api.tracks("genre=${java.net.URLEncoder.encode(g, "UTF-8")}&sort=random&limit=200") }
                .onSuccess { state.player.play(it, 0) }
            }
          }, label = { Text(g) })
        }
      }
    }
  }
}

@Composable
private fun DiscoverShelf(state: AppState, s: JSONObject) {
  val items = remember(s) { s.optJSONArray("items").mapObjects(::parseOnline) }
  val rawTitle = s.optString("title").takeIf { !s.isNull("title") && it.isNotBlank() }
  val title = rawTitle ?: shelfTitle(s.optString("titleKey"), s.optJSONObject("titleVars"))
  val sub = if (s.isNull("subtitleKey")) null else shelfTitle(s.optString("subtitleKey"))
  ShelfRow(title, items, subtitle = sub) { i, _ -> OnlineCard(state, items, i) }
}

// ---- Search ----------------------------------------------------------------------------

@Composable
fun SearchScreen(state: AppState) {
  var field by rememberSaveable(stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue("")) }
  val query = field.text
  var local by remember { mutableStateOf<SearchResult?>(null) }
  var online by remember { mutableStateOf<OnlineSearchResult?>(null) }
  var mixes by remember { mutableStateOf<ArtistMixes?>(null) }
  var playlists by remember { mutableStateOf<List<OnlineItem>>(emptyList()) }
  var onlineLoading by remember { mutableStateOf(false) }
  var history by remember { mutableStateOf<SearchHistory?>(null) }
  val focus = remember { FocusRequester() }
  val keyboard = LocalSoftwareKeyboardController.current
  val lang = java.util.Locale.getDefault().language
  val q = query.trim()
  // Nothing typed: the user's search history (read again each time, so a
  // pick from the results shows up first).
  LaunchedEffect(q.isEmpty()) {
    if (q.isEmpty()) history = runCatching { state.api.searchHistory() }.getOrNull() ?: history
  }
  LaunchedEffect(query) {
    if (q.isEmpty()) { onlineLoading = false; local = null; online = null; mixes = null; playlists = emptyList(); return@LaunchedEffect }
    delay(300)
    local = runCatching { state.api.search(q) }.getOrNull()
    onlineLoading = true
    delay(400)
    online = runCatching { state.api.onlineSearch(q) }.getOrNull()
    onlineLoading = false
    mixes = null
    playlists = emptyList()
    // Playlists and the artist's mixes follow the main results.
    coroutineScope {
      launch { playlists = runCatching { state.api.onlinePlaylists(q) }.getOrDefault(emptyList()) }
      if (q.length >= 2) launch { mixes = runCatching { state.api.artistMixes(q, lang) }.getOrNull() }
    }
  }
  // A result picked from this search is remembered together with the text.
  fun libraryPick(kind: String, id: Long) = { state.rememberSearch(q, org.json.JSONObject().put("source", "library").put("kind", kind).put("id", id)) }
  fun onlinePick(item: OnlineItem) = { state.rememberSearch(q, org.json.JSONObject().put("source", "online").put("online", item.raw)) }
  fun fill(text: String) {
    val value = "$text "
    field = TextFieldValue(value, selection = TextRange(value.length))
    runCatching { focus.requestFocus() }
    keyboard?.show()
  }
  val discovery = if (q.isEmpty()) rememberSearchDiscovery(state, lang) else null
  val selection = rememberSongSelection("search")
  SelectionScaffold(state, local?.tracks.orEmpty().take(10), selection, q) { pad ->
  LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = pad)) {
    item {
      OutlinedTextField(
        value = field, onValueChange = { field = it }, singleLine = true,
        leadingIcon = { Icon(FluentIcons.Search, null) },
        trailingIcon = if (query.isNotEmpty()) { { IconButton(onClick = { field = TextFieldValue("") }) { Icon(FluentIcons.Close, stringResource(R.string.search_clear)) } } } else null,
        placeholder = { Text(stringResource(R.string.search_hint)) },
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { state.rememberSearch(q); keyboard?.hide() }),
        modifier = Modifier.fillMaxWidth().padding(16.dp).focusRequester(focus),
      )
    }
    if (discovery != null) {
      item("discovery") { SearchDiscovery(state, discovery) }
      history?.let { h -> searchHistorySection(state, h, onChange = { history = it }, onOpen = { field = TextFieldValue(it, selection = TextRange(it.length)); keyboard?.hide() }, onFill = ::fill) }
    }
    if (discovery != null) return@LazyColumn
    local?.let { r ->
      if (r.tracks.isEmpty() && r.albums.isEmpty() && r.artists.isEmpty()) item { EmptyText(stringResource(R.string.search_no_local)) }
      if (r.artists.isNotEmpty()) item { ShelfRow(stringResource(R.string.artists), r.artists) { _, a -> ArtistCard(state, a, onPick = libraryPick("artist", a.id)) } }
      if (r.tracks.isNotEmpty()) {
        item { SectionTitle(stringResource(R.string.songs)) }
        itemsIndexed(r.tracks.take(10), key = { _, t -> "lt-${t.id}" }) { i, t -> TrackRow(state, r.tracks, i, selection = selection, playSingle = true, onPick = libraryPick("track", t.id)) }
      }
      if (r.albums.isNotEmpty()) item { ShelfRow(stringResource(R.string.albums), r.albums) { _, a -> AlbumCard(state, a, onPick = libraryPick("album", a.id)) } }
    }
    if (onlineLoading) item { Loading() }
    online?.let { r ->
      if (r.tracks.isNotEmpty() || r.albums.isNotEmpty()) item { SectionTitle(stringResource(R.string.search_online)) }
      itemsIndexed(r.tracks.take(12), key = { i, t -> "ot-$i-${t.id}" }) { i, t -> OnlineTrackRow(state, r.tracks, i, playSingle = true, onPick = onlinePick(t)) }
      mixes?.mixes?.takeIf { it.isNotEmpty() }?.let { list -> item { ShelfRow(stringResource(R.string.search_mixes, mixes?.artist ?: query), list) { i, m -> OnlineCard(state, list, i, onPick = onlinePick(m)) } } }
      if (r.albums.isNotEmpty()) item { ShelfRow(stringResource(R.string.albums_online), r.albums) { i, a -> OnlineCard(state, r.albums, i, onPick = onlinePick(a)) } }
      val lists = ((mixes?.playlists ?: emptyList()) + playlists).distinctBy { it.key }
      if (lists.isNotEmpty()) item { ShelfRow(stringResource(R.string.playlists_online), lists) { i, p -> OnlineCard(state, lists, i, onPick = onlinePick(p)) } }
      if (r.artists.isNotEmpty()) item { ShelfRow(stringResource(R.string.artists_online), r.artists) { i, a -> OnlineCard(state, r.artists, i, onPick = onlinePick(a)) } }
    }
  }
}
}

/**
 * Like YouTube Music: results picked from earlier searches as covers, then
 * the search texts (tap = search again, arrow = edit the text, long press =
 * remove it).
 */
private fun LazyListScope.searchHistorySection(
  state: AppState,
  history: SearchHistory,
  onChange: (SearchHistory) -> Unit,
  onOpen: (String) -> Unit,
  onFill: (String) -> Unit,
) {
  if (history.items.isEmpty() && history.queries.isEmpty()) return
  item(key = "sh-head") {
    Row(Modifier.fillMaxWidth().padding(end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
      Box(Modifier.weight(1f)) { SectionTitle(stringResource(R.string.search_recent)) }
      androidx.compose.material3.TextButton(onClick = {
        onChange(SearchHistory(emptyList(), emptyList()))
        state.scope.launch { runCatching { state.api.clearSearchHistory() } }
      }) { Text(stringResource(R.string.search_clear)) }
    }
  }
  if (history.items.isNotEmpty()) item(key = "sh-items") {
    LazyRow(contentPadding = PaddingValues(horizontal = 10.dp)) {
      itemsIndexed(history.items, key = { _, p -> p.key }) { _, pick ->
        // Picking it again moves it to the front next time.
        val again = {
          state.rememberSearch(null, pick.track?.let { org.json.JSONObject().put("source", "library").put("kind", "track").put("id", it.id) }
            ?: pick.album?.let { org.json.JSONObject().put("source", "library").put("kind", "album").put("id", it.id) }
            ?: pick.artist?.let { org.json.JSONObject().put("source", "library").put("kind", "artist").put("id", it.id) }
            ?: pick.online?.let { org.json.JSONObject().put("source", "online").put("online", it.raw) })
        }
        when {
          pick.track != null -> TrackCard(state, listOf(pick.track), 0, onPick = again)
          pick.album != null -> AlbumCard(state, pick.album, onPick = again)
          pick.artist != null -> ArtistCard(state, pick.artist, onPick = again)
          pick.online != null -> OnlineCard(state, listOf(pick.online), 0, onPick = again)
        }
      }
    }
  }
  items(history.queries.take(10), key = { "sh-q-$it" }) { text ->
    SearchHistoryRow(text, onOpen = { onOpen(text) }, onFill = { onFill(text) }, onRemove = {
      onChange(history.copy(queries = history.queries - text))
      state.scope.launch { runCatching { state.api.forgetSearch(text) } }
    })
  }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SearchHistoryRow(text: String, onOpen: () -> Unit, onFill: () -> Unit, onRemove: () -> Unit) {
  var menu by remember { mutableStateOf(false) }
  Box {
    Row(
      Modifier.fillMaxWidth().combinedClickable(onClick = onOpen, onLongClick = { menu = true }).padding(start = 20.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Icon(FluentIcons.History, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
      Spacer(Modifier.width(24.dp))
      Text(text, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
      IconButton(onClick = onFill) { Icon(FluentIcons.ArrowUpLeft, stringResource(R.string.search_use_text), tint = MaterialTheme.colorScheme.onSurfaceVariant) }
    }
    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
      DropdownMenuItem(text = { Text(stringResource(R.string.search_remove)) }, onClick = { menu = false; onRemove() })
    }
  }
}

// ---- Library ---------------------------------------------------------------------------

@Composable
fun LibraryScreen(state: AppState) {
  var tab by rememberSaveable { mutableIntStateOf(0) }
  val tabs = listOf(R.string.playlists, R.string.albums, R.string.artists, R.string.songs, R.string.recent)
  Column(Modifier.fillMaxSize()) {
    Text(stringResource(R.string.nav_library), style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.Bold, modifier = Modifier.padding(16.dp))
    LazyRow(contentPadding = PaddingValues(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      itemsIndexed(tabs) { i, res -> FilterChip(selected = tab == i, onClick = { tab = i }, label = { Text(stringResource(res)) }) }
    }
    Spacer(Modifier.height(8.dp))
    when (tab) {
      0 -> PlaylistsTab(state)
      1 -> AlbumsTab(state)
      2 -> ArtistsTab(state)
      3 -> TracksTab(state, "sort=alpha&limit=500")
      else -> TracksTab(state, null)
    }
  }
}

@Composable
fun PlaylistsTab(state: AppState, inSheet: Boolean = false) {
  val data = rememberLoad("playlists") { state.api.playlists() }
  var create by remember { mutableStateOf(false) }
  if (create) SavePlaylistDialog(state, emptyList(), onDismiss = { create = false }, onSaved = { data.reload(); state.navigate(Route.Playlist(it)) })
  val list = androidx.compose.foundation.lazy.rememberLazyListState()
  LazyColumn((if (inSheet) Modifier.listInSheet(list) else Modifier).fillMaxSize(), state = list) {
    item {
      androidx.compose.material3.TextButton(onClick = { create = true }, modifier = Modifier.padding(horizontal = 12.dp)) { Text(stringResource(R.string.create_playlist)) }
      ListRow(icon = { Icon(FluentIcons.Favorite, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(40.dp)) },
        title = stringResource(R.string.liked_songs), subtitle = stringResource(R.string.kind_playlist)) { state.navigate(Route.Liked) }
      OfflineEntry(state)
    }
    data.error?.let { e -> item { ErrorBox(state.errorText(e)) { data.reload() } } }
    if (data.loading && data.value == null) item { Loading() }
    items(data.value.orEmpty(), key = { "pl-${it.id}" }) { pl: Playlist ->
      ListRow(icon = { Artwork(if (pl.trackCount > 0) pl.artwork else null, Modifier.size(52.dp), size = 128, placeholder = FluentIcons.QueueMusic) },
        title = pl.name, subtitle = (if (pl.smart) stringResource(R.string.kind_smart_playlist) + " · " else "") + stringResource(R.string.count_songs, pl.trackCount) + if (!pl.own) " · ${pl.owner}" else "") {
        state.navigate(Route.Playlist(pl.id))
      }
    }
  }
}

@Composable
private fun AlbumsTab(state: AppState) {
  val data = rememberLoad("albums") { state.api.albums("recent") }
  LazyColumn(Modifier.fillMaxSize()) {
    data.error?.let { e -> item { ErrorBox(state.errorText(e)) { data.reload() } } }
    if (data.loading && data.value == null) item { Loading() }
    items(data.value.orEmpty(), key = { "al-${it.id}" }) { a: Album ->
      ListRow(icon = { Artwork(a.artwork, Modifier.size(52.dp), size = 128) }, title = a.title,
        subtitle = listOfNotNull(a.artist.ifBlank { null }, a.year?.toString()).joinToString(" · ")) { state.navigate(Route.Album(a.id)) }
    }
    if (data.value?.isEmpty() == true) item { EmptyText(stringResource(R.string.empty_library)) }
  }
}

@Composable
private fun ArtistsTab(state: AppState) {
  // All artists, or only the followed ones (their new releases are announced).
  var followed by rememberSaveable { mutableStateOf(false) }
  val data = rememberLoad("artists", followed) { state.api.artists(followed = followed) }
  LazyColumn(Modifier.fillMaxSize()) {
    item {
      Row(Modifier.padding(horizontal = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        FilterChip(selected = !followed, onClick = { followed = false }, label = { Text(stringResource(R.string.artists_all)) })
        FilterChip(selected = followed, onClick = { followed = true }, label = { Text(stringResource(R.string.artists_followed)) })
      }
    }
    data.error?.let { e -> item { ErrorBox(state.errorText(e)) { data.reload() } } }
    if (data.loading && data.value == null) item { Loading() }
    if (followed && !data.loading && data.value?.isEmpty() == true) item { EmptyText(stringResource(R.string.artists_followed_empty)) }
    items(data.value.orEmpty(), key = { "ar-${it.id}" }) { a: Artist ->
      ListRow(icon = { Artwork(a.artwork, Modifier.size(52.dp), shape = androidx.compose.foundation.shape.CircleShape, size = 128) },
        title = a.name, subtitle = stringResource(R.string.count_songs, a.trackCount)) { state.navigate(Route.Artist(a.id)) }
    }
  }
}

/** query == null → listening history. */
@Composable
private fun TracksTab(state: AppState, query: String?) {
  val data = rememberLoad("tracks", query) { if (query == null) state.api.recent() else state.api.tracks(query) }
  TrackListScreen(state, data, header = null)
}

@Composable
fun LikedScreen(state: AppState) {
  val data = rememberLoad("liked") { state.api.tracks("favorites=1&limit=500") }
  TrackListScreen(state, data, header = {
    HeaderBlock(null, stringResource(R.string.kind_playlist), stringResource(R.string.liked_songs),
      stringResource(R.string.count_songs, data.value?.size ?: 0)) { PlayShuffle(state, data.value.orEmpty()) }
  })
}

@Composable
fun TrackListScreen(state: AppState, data: LoadState<List<Track>>, header: (@Composable () -> Unit)?) {
  val selection = rememberSongSelection(data)
  SelectionScaffold(state, data.value.orEmpty(), selection, "") { pad ->
  LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = pad)) {
    header?.let { item { it() } }
    data.error?.let { e -> item { ErrorBox(state.errorText(e)) { data.reload() } } }
    if (data.loading && data.value == null) item { Loading() }
    val tracks = data.value.orEmpty()
    if (!data.loading && tracks.isEmpty() && data.error == null) item { EmptyText(stringResource(R.string.empty_list)) }
    itemsIndexed(tracks, key = { i, t -> "t-$i-${t.id}" }) { i, _ -> TrackRow(state, tracks, i, selection = selection) }
  }
}
}

@Composable
fun PlayShuffle(state: AppState, tracks: List<Track>, offline: Boolean = true, downloadsOnly: Boolean = false) {
  FilledIconButton(onClick = { state.player.play(tracks, 0, downloadsOnly = downloadsOnly) }, enabled = tracks.isNotEmpty(), modifier = Modifier.size(56.dp)) {
    Icon(FluentIcons.PlayArrow, stringResource(R.string.play), modifier = Modifier.size(32.dp))
  }
  IconButton(onClick = { state.player.play(tracks, 0, shuffle = true, downloadsOnly = downloadsOnly) }, enabled = tracks.isNotEmpty()) {
    Icon(FluentIcons.Shuffle, stringResource(R.string.shuffle))
  }
  // Save these songs on the phone.
  if (offline) OfflineButton(state, tracks)
}

@Composable
fun ListRow(icon: @Composable () -> Unit, title: String, subtitle: String, onClick: () -> Unit) {
  Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
    icon()
    Spacer(Modifier.width(12.dp))
    Column(Modifier.weight(1f)) {
      Text(title, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
      if (subtitle.isNotBlank()) Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
  }
}
