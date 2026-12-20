package com.gharmonize.player.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerChoiceTest {
  private val home = "http://192.168.1.20:5175"
  private val tailnet = "http://100.100.1.2:5175"
  private val funnel = "https://server.example.ts.net"
  private val all = ServerChoice.order(listOf(funnel, tailnet, home), last = funnel)

  private fun pick(delays: Map<String, Long>, onBetter: (String) -> Unit = {}) = runBlocking {
    ServerChoice.pick(CoroutineScope(Dispatchers.IO), all, graceMs = 300, limitMs = 2000,
      probe = { base -> delays[base]?.let { Thread.sleep(it); true } ?: false }, onBetter = onBetter)
  }

  @Test fun ranksAddresses() {
    for (a in listOf(home, "http://10.0.0.2:5175", "http://172.16.5.9:5175", "http://nas:5174", "http://nas.local", "http://[fd8a:7c21::5]:5175"))
      assertEquals(a, ServerChoice.HOME, ServerChoice.rank(a))
    for (a in listOf(tailnet, "http://server.example.ts.net:5175", "http://[fd7a:115c:a1e0::1]:5175"))
      assertEquals(a, ServerChoice.TAILNET, ServerChoice.rank(a))
    for (a in listOf(funnel, "https://music.example.com", "http://172.32.0.1", "http://100.128.0.1", "http://8.8.8.8", "not a url"))
      assertEquals(a, ServerChoice.INTERNET, ServerChoice.rank(a))
  }

  @Test fun lastAddressOnlyBreaksTies() {
    assertEquals(listOf(home, tailnet, funnel), all)
    assertEquals(listOf("http://10.0.0.3", home), ServerChoice.order(listOf(home, "http://10.0.0.3"), "http://10.0.0.3"))
  }

  @Test fun homeWinsEvenWhenSlower() = assertEquals(home, pick(mapOf(home to 120L, tailnet to 40L, funnel to 0L)))

  @Test fun awayUsesWhatAnswers() {
    assertEquals(funnel, pick(mapOf(funnel to 20L)))
    assertEquals(tailnet, pick(mapOf(tailnet to 60L, funnel to 0L)))
    assertNull(pick(emptyMap()))
  }

  @Test fun lateHomeAnswerStillTakesOver() = runBlocking {
    val better = CompletableDeferred<String>()
    assertEquals(funnel, pick(mapOf(home to 900L, funnel to 0L)) { better.complete(it) })
    assertEquals(home, withTimeout(3000) { better.await() })
  }
}
