package com.gharmonize.player.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.SystemClock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.net.HttpURLConnection
import java.net.URL

/**
 * Picks the server address that works right now. The pairing QR code carries
 * every known address (home network, Tailscale, custom). All are tried at once
 * and the home network wins whenever it answers (see [ServerChoice]). The
 * choice is dropped when the phone's network changes and re-probed on the next
 * request.
 */
class ServerManager(context: Context, private val prefs: Prefs) {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val mutex = Mutex()
  private val lock = Any()
  @Volatile private var current: String? = null
  /** Bumped on every network change: older probe results no longer count. */
  @Volatile private var generation = 0
  private val _active = MutableStateFlow<String?>(null)
  val active: StateFlow<String?> = _active
  private val connectivity = context.getSystemService(ConnectivityManager::class.java)
  private val localNetworks = java.util.concurrent.ConcurrentHashMap.newKeySet<Network>()
  private var lastTransports: List<Boolean>? = null
  @Volatile private var lastHomeCheck = 0L

  init {
    connectivity?.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) = invalidate()
      override fun onLost(network: Network) = invalidate()
      override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
        // A VPN (Tailscale) going up or down, or moving between Wi-Fi and
        // mobile data underneath, changes what is reachable.
        val transports = TRANSPORTS.map(caps::hasTransport)
        if (transports != lastTransports) {
          lastTransports = transports
          invalidate()
        }
      }
    })
    // With a VPN on, the default network stays the VPN when the phone joins the
    // home Wi-Fi, so Wi-Fi / Ethernet themselves are watched too.
    connectivity?.registerNetworkCallback(
      NetworkRequest.Builder()
        .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
        .addTransportType(NetworkCapabilities.TRANSPORT_ETHERNET)
        .build(),
      object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { localNetworks += network; invalidate() }
        override fun onLost(network: Network) { localNetworks -= network; invalidate() }
      },
    )
  }

  fun invalidate() = synchronized(lock) {
    generation++
    lastHomeCheck = 0L
    current = null
    _active.value = null
  }

  private fun publish(base: String, forGeneration: Int) = synchronized(lock) {
    if (forGeneration != generation) return@synchronized
    current = base
    _active.value = base
    prefs.lastGoodServer = base
  }

  /** Metered (mobile data) networks use the "mobile" streaming quality. */
  fun isMetered(): Boolean = connectivity?.isActiveNetworkMetered ?: false

  suspend fun current(): String? {
    current?.let { return it }
    return mutex.withLock {
      current ?: run {
        val gen = generation
        ServerChoice.pick(
          scope, ServerChoice.order(prefs.servers, prefs.lastGoodServer),
          // A sleeping Wi-Fi radio can take a moment to reach the home server.
          graceMs = if (localNetworks.isEmpty()) 300 else 1200, limitMs = 6000,
          probe = { probe(it) }, onBetter = { publish(it, gen) },
        )?.also { publish(it, gen) }
      }
    }
  }

  /** For Media3 loader threads (already off the main thread). */
  fun currentBlocking(): String? = current ?: runBlocking { current() }

  /**
   * Moves back to the home network when it answers again, without dropping the
   * working address meanwhile. Cheap to call often.
   */
  fun preferHome(force: Boolean = false) {
    val now = current ?: return
    if (localNetworks.isEmpty() || ServerChoice.rank(now) == ServerChoice.HOME) return
    val time = SystemClock.elapsedRealtime()
    if (!force && lastHomeCheck != 0L && time - lastHomeCheck < 30_000) return
    lastHomeCheck = time
    val gen = generation
    scope.launch {
      prefs.servers.filter { ServerChoice.rank(it) == ServerChoice.HOME }.firstOrNull { probe(it) }?.let { publish(it, gen) }
    }
  }

  fun probe(base: String, timeoutMs: Int = 2500): Boolean = check(base, timeoutMs) == null

  /** Null when the server answers at [base], otherwise why it does not. */
  fun check(base: String, timeoutMs: Int = 2500): String? = try {
    val conn = URL("$base/api/player/status").openConnection() as HttpURLConnection
    conn.connectTimeout = timeoutMs
    conn.readTimeout = timeoutMs
    conn.setRequestProperty("Accept", "application/json")
    try {
      val code = conn.responseCode
      when {
        code != 200 -> "HTTP $code"
        !conn.inputStream.bufferedReader().use { it.readText() }.contains("\"enabled\":true") -> "Not a Gharmonize Player server"
        else -> null
      }
    } finally {
      conn.disconnect()
    }
  } catch (e: Exception) {
    e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName
  }

  private companion object {
    val TRANSPORTS = listOf(
      NetworkCapabilities.TRANSPORT_VPN, NetworkCapabilities.TRANSPORT_WIFI,
      NetworkCapabilities.TRANSPORT_CELLULAR, NetworkCapabilities.TRANSPORT_ETHERNET,
    )
  }
}
