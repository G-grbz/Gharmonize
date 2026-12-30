package com.gharmonize.player.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.focusRequester
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import com.gharmonize.player.App
import com.gharmonize.player.R
import com.gharmonize.player.data.PairLink
import com.gharmonize.player.data.PairLinks
import com.gharmonize.player.playback.PlayerController
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
  private val pendingLink = mutableStateOf<PairLink?>(null)
  private val resumeTick = androidx.compose.runtime.mutableIntStateOf(0)
  /** Online album to open (tapped "new release" notification). */
  private val pendingOpen = mutableStateOf<String?>(null)

  override fun attachBaseContext(newBase: android.content.Context) {
    super.attachBaseContext(com.gharmonize.player.AppLocale.wrap(newBase))
  }

  override fun onResume() {
    super.onResume()
    resumeTick.intValue += 1
    com.gharmonize.player.playback.Offline.refreshArtwork()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Reopened from recents (or recreated), the activity gets its original
    // intent again: that pairing link was used already.
    val fromHistory = ((intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    if (savedInstanceState == null && !fromHistory) {
      pendingLink.value = linkFrom(intent)
      pendingOpen.value = intent?.getStringExtra(com.gharmonize.player.data.ReleaseNotifier.EXTRA_OPEN)
    }
    if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
    }
    // Unfinished "save on the phone" downloads continue.
    com.gharmonize.player.playback.Offline.resume(this)
    setContent {
      Root(pendingLink.value, resumeTick.intValue, pendingOpen.value, onOpened = { pendingOpen.value = null }) { pendingLink.value = null }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    linkFrom(intent)?.let { pendingLink.value = it }
    intent.getStringExtra(com.gharmonize.player.data.ReleaseNotifier.EXTRA_OPEN)?.let { pendingOpen.value = it }
  }

  /** gharmonize://pair?link=<encoded pairing link> or a direct pairing http link. */
  private fun linkFrom(intent: Intent?): PairLink? {
    val data = intent?.data ?: return null
    val raw = data.getQueryParameter("link") ?: data.toString()
    return PairLinks.parse(raw)
  }
}

@Composable
private fun Root(link: PairLink?, resumeTick: Int, open: String?, onOpened: () -> Unit, onLinkUsed: () -> Unit) {
  val app = App.instance
  var theme by remember { mutableStateOf(app.prefs.theme) }
  remember { Appearance.load(app.prefs); true }
  var signedIn by remember { mutableStateOf(app.prefs.signedIn) }
  val signedOutTick by app.signedOut.collectAsState()
  LaunchedEffect(signedOutTick) { if (signedOutTick > 0) signedIn = false }

  GharmonizeTheme(theme) {
    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
      if (!signedIn || link != null) {
        ConnectScreen(link, onLinkFailed = if (signedIn) onLinkUsed else null) {
          onLinkUsed()
          signedIn = true
        }
      } else {
        MainUi(theme, resumeTick, open, onOpened, onTheme = { theme = it; app.prefs.theme = it }) {
          app.prefs.signOut()
          signedIn = false
        }
      }
    }
  }
}

@Composable
private fun MainUi(theme: String, resumeTick: Int, open: String?, onOpened: () -> Unit, onTheme: (String) -> Unit, onSignOut: () -> Unit) {
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val player = remember { PlayerController(context.applicationContext) }
  val state = remember { AppState(context, scope, player) }
  DisposableEffect(Unit) {
    player.connect()
    player.onCastEnded = { device, lost -> state.messageRes(if (lost) R.string.cast_lost else R.string.cast_ended, device.name) }
    player.onCastError = { state.message(state.errorText(it)) }
    onDispose { player.release() }
  }
  // A speaker or TV may still be playing what was started here earlier.
  LaunchedEffect(state.me?.canCast, player.connected, resumeTick) {
    if (state.me?.canCast == true && player.connected) player.resumeCast(state.api, scope)
  }
  androidx.lifecycle.compose.LifecycleStartEffect(player) {
    player.visible = true
    onStopOrDispose { player.visible = false }
  }
  val activeServer by App.instance.servers.active.collectAsState()
  LaunchedEffect(activeServer) { if (activeServer != null) state.refreshServers() }
  LaunchedEffect(Unit) {
    state.loadMe()
    state.refreshDownloads()
    state.startPolling()
  }
  // Rights can change while the app is in the background (e.g. downloads
  // allowed by an admin): re-read them whenever the app comes back.
  LaunchedEffect(resumeTick) {
    App.instance.servers.preferHome()
    if (resumeTick > 1) state.loadMe()
    state.checkNotifications()
  }
  // A tapped "new release" notification opens that album.
  LaunchedEffect(open) {
    val raw = open ?: return@LaunchedEffect
    runCatching { com.gharmonize.player.data.parseOnline(org.json.JSONObject(raw)) }.getOrNull()?.let { state.navigate(Route.OnlineAlbum(it)) }
    onOpened()
  }
  ReleaseTextFocus(playerOpen = state.top == Route.NowPlaying)
  BackHandler(enabled = state.stack.size > 1) { state.back() }

  Box(Modifier.fillMaxSize()) {
    // Keep only the visible page and pages directly beneath a full player.
    // Their loaded data, lazy rows, scroll offsets and text fields stay together
    // even when opening Equalizer or an artist from the full player.
    val stack = state.stack
    for (index in stack.indices) {
      val visible = index == stack.lastIndex
      val page = stack[index]
      if (page == Route.NowPlaying || (!visible && stack[index + 1] != Route.NowPlaying)) continue
      key(index) {
        if (page is Route.Wrapped) {
          if (visible) WrappedScreen(state, page.year)
        } else {
          PageScaffold(state, page, visible, theme, onTheme, onSignOut)
        }
      }
    }
    if (state.top == Route.NowPlaying) {
      // Selection handlers in a covered list must not consume the first Back.
      BackHandler { state.back() }
      NowPlayingScreen(state)
    }
  }
}

/**
 * A text field keeps the focus after its keyboard was hidden, also under the
 * full player. The keyboard then came back over whatever was open whenever a
 * sheet, menu or dialog closed. Hiding the keyboard or opening the full player
 * ends the input; the text stays. The focus moves to an invisible spot: merely
 * cleared, Android may hand it straight back to the first field of the page.
 */
@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun ReleaseTextFocus(playerOpen: Boolean) {
  val rest = remember { androidx.compose.ui.focus.FocusRequester() }
  val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
  val shown = androidx.compose.foundation.layout.WindowInsets.isImeVisible
  var wasShown by remember { mutableStateOf(false) }
  Box(Modifier.size(1.dp).focusRequester(rest).focusable())
  LaunchedEffect(shown) {
    if (wasShown && !shown) runCatching { rest.requestFocus() }
    wasShown = shown
  }
  LaunchedEffect(playerOpen) {
    if (playerOpen) {
      runCatching { rest.requestFocus() }
      keyboard?.hide()
    }
  }
}

@Composable
private fun PageScaffold(state: AppState, page: Route, visible: Boolean, theme: String,
  onTheme: (String) -> Unit, onSignOut: () -> Unit) {
  Scaffold(
    // An unplaced page cannot draw, receive gestures or take accessibility focus.
    modifier = Modifier.layout { child, constraints ->
      if (visible) {
        val content = child.measure(constraints)
        layout(content.width, content.height) { content.placeRelative(0, 0) }
      } else layout(constraints.maxWidth, constraints.maxHeight) {}
    },
    snackbarHost = { SnackbarHost(state.snackbar) },
    bottomBar = {
      Column {
        // Keep the bottom inset constant even at the very end of a list.
        MiniPlayer(state, visible)
        NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainerLow) {
          val tabs = listOf(
            Triple(Route.Home, FluentIcons.Home, R.string.nav_home),
            Triple(Route.Search, FluentIcons.Search, R.string.nav_search),
            Triple(Route.Library, FluentIcons.LibraryMusic, R.string.nav_library),
            Triple(Route.Downloads, FluentIcons.Download, R.string.nav_downloads),
            Triple(Route.Settings, FluentIcons.Settings, R.string.nav_settings),
          )
          val root = state.stack.first()
          tabs.forEach { (route, icon, label) ->
            NavigationBarItem(
              selected = root == route,
              onClick = { state.navigate(route) },
              icon = { Icon(icon, null) },
              label = { Text(stringResource(label), maxLines = 1) },
            )
          }
        }
      }
    },
  ) { padding ->
    Box(Modifier.padding(padding).fillMaxSize()) {
      when (val r = page) {
        Route.Home -> HomeScreen(state)
        Route.Search -> SearchScreen(state)
        Route.Library -> LibraryScreen(state)
        Route.Playlists -> PlaylistsScreen(state)
        Route.Downloads -> DownloadsScreen(state)
        Route.Settings -> SettingsScreen(state, theme, onTheme) {
          state.scope.launch {
            state.api.logout()
            onSignOut()
          }
        }
        Route.Liked -> LikedScreen(state)
        is Route.Album -> AlbumScreen(state, r.id)
        is Route.Artist -> ArtistScreen(state, r.id)
        is Route.Playlist -> PlaylistScreen(state, r.id)
        is Route.OnlineAlbum -> OnlineAlbumScreen(state, r.item)
        is Route.OnlineArtist -> OnlineArtistScreen(state, r.id, r.name, r.artistId)
        is Route.Mix -> MixScreen(state, r.id)
        Route.Stats -> StatsScreen(state)
        Route.Equalizer -> EqualizerScreen(state)
        Route.Offline -> OfflineScreen(state)
        Route.Notifications -> NotificationsScreen(state)
        is Route.Wrapped -> Unit
        Route.NowPlaying -> Unit
      }
    }
  }
}
