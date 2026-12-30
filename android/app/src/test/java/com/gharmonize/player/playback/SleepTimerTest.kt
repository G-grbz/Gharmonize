package com.gharmonize.player.playback

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SleepTimerTest {
  private var now = 1_000L
  private val timer = SleepTimer { now }

  @Test fun fadesOutAndStopsOnce() {
    timer.set(15)
    assertEquals(15, timer.minutesLeft())
    assertEquals(SleepTimer.Step(1f, false), timer.step(true))
    now += 15 * 60_000L - SleepTimer.FADE_MS / 2
    assertEquals(1, timer.minutesLeft())
    assertEquals(0.5f, timer.step(true).volume, 0.001f)
    now += SleepTimer.FADE_MS / 2 + 200
    assertEquals(SleepTimer.Step(1f, true), timer.step(true))
    assertEquals(SleepTimer.OFF, timer.state.value.choice)
    assertFalse(timer.step(true).stop)
  }

  @Test fun turningItOffRestoresTheVolume() {
    timer.set(15)
    now += 15 * 60_000L - 1_000
    assertTrue(timer.step(true).volume < 0.1f)
    timer.set(SleepTimer.OFF)
    assertEquals(SleepTimer.Step(), timer.step(true))
  }

  @Test fun neverStopsMusicStartedAfterItRanOut() {
    timer.set(15)
    now += 15 * 60_000L + 100
    assertFalse(timer.step(false).stop)
    timer.set(15)
    now += 60 * 60_000L
    assertFalse(timer.step(true).stop)
    assertEquals(SleepTimer.OFF, timer.state.value.choice)
  }

  @Test fun endOfSongHasNoTime() {
    timer.set(SleepTimer.END_OF_SONG)
    assertTrue(timer.endOfSong)
    now += 10 * 60 * 60_000L
    assertEquals(SleepTimer.Step(), timer.step(true))
    assertTrue(timer.endOfSong)
  }

  @Test fun oneButtonStepsThroughAllChoices() {
    val seen = generateSequence(SleepTimer.after(SleepTimer.OFF)) { SleepTimer.after(it).takeIf { next -> next != SleepTimer.OFF } }.toList()
    assertEquals(SleepTimer.CHOICES, seen)
  }
}
