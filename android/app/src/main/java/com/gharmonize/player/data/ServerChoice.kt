package com.gharmonize.player.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.net.URI

/** Which address to use when several answer: home network, then Tailscale, then the internet. */
object ServerChoice {
  const val HOME = 0
  const val TAILNET = 1
  const val INTERNET = 2

  fun rank(base: String): Int {
    val uri = runCatching { URI(base) }.getOrNull() ?: return INTERNET
    val host = uri.host?.lowercase()?.removeSurrounding("[", "]") ?: return INTERNET
    if (':' in host) return when {
      host.startsWith("fd7a:115c:a1e0:") -> TAILNET
      host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:") -> HOME
      else -> INTERNET
    }
    val ip = host.split('.').map { it.toIntOrNull() ?: -1 }
    if (ip.size == 4 && ip.all { it in 0..255 }) return when {
      ip[0] == 10 || (ip[0] == 172 && ip[1] in 16..31) || (ip[0] == 192 && ip[1] == 168) || (ip[0] == 169 && ip[1] == 254) -> HOME
      ip[0] == 100 && ip[1] in 64..127 -> TAILNET
      else -> INTERNET
    }
    // The https ts.net address may be a public Funnel that detours through the
    // internet, so the direct http one goes first.
    if (host.endsWith(".ts.net")) return if (uri.scheme == "https") INTERNET else TAILNET
    if ('.' !in host || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home.arpa")) return HOME
    return INTERNET
  }

  /** Best kind of address first; among equals the one that worked last. */
  fun order(servers: List<String>, last: String?): List<String> =
    servers.sortedWith(compareBy({ rank(it) }, { it != last }))

  /**
   * Tries all addresses (best first) at once. After the first answer, better
   * ones get [graceMs] more; one that answers later still is reported through
   * [onBetter]. Returns null when none answers within [limitMs].
   */
  suspend fun pick(
    scope: CoroutineScope, ordered: List<String>, graceMs: Long, limitMs: Long,
    probe: (String) -> Boolean, onBetter: (String) -> Unit,
  ): String? {
    val results = Channel<Pair<Int, Boolean>>(Channel.UNLIMITED)
    ordered.forEachIndexed { i, base -> scope.launch { results.send(i to probe(base)) } }
    val pending = ordered.indices.toMutableSet()
    var best = ordered.size
    suspend fun collect() {
      while (pending.any { it < best }) {
        val (i, ok) = results.receive()
        pending -= i
        if (!ok || i > best) continue
        val first = best == ordered.size
        best = i
        if (first) return
      }
    }
    withTimeoutOrNull(limitMs) { collect() }
    if (best == ordered.size) return null
    withTimeoutOrNull(graceMs) { collect() }
    val chosen = best
    if (pending.any { it < chosen }) scope.launch {
      withTimeoutOrNull(limitMs) { collect() }
      if (best < chosen) onBetter(ordered[best])
    }
    return ordered[chosen]
  }
}
