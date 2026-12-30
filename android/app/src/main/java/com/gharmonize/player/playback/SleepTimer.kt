package com.gharmonize.player.playback

import android.os.SystemClock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * Stops the music after some minutes (it fades out first) or at the end of the
 * current song. The playback service asks it on every tick what to do.
 */
class SleepTimer(private val clock: () -> Long = SystemClock::elapsedRealtime) {
  /** [choice]: minutes, [END_OF_SONG] or [OFF]. [until]: on the [clock], 0 without a time. */
  data class State(val choice: Int = OFF, val until: Long = 0)
  data class Step(val volume: Float = 1f, val stop: Boolean = false)

  private val current = MutableStateFlow(State())
  val state: StateFlow<State> = current
  val endOfSong get() = current.value.choice == END_OF_SONG

  fun set(choice: Int) {
    current.value = if (choice > 0) State(choice, clock() + choice * 60_000L) else State(choice)
  }

  fun minutesLeft(): Int = ((current.value.until - clock()).coerceAtLeast(0) + 59_999).div(60_000).toInt()

  fun step(playing: Boolean): Step {
    val until = current.value.until
    if (until == 0L) return Step()
    val left = until - clock()
    if (left > 0) return Step((left.toFloat() / FADE_MS).coerceIn(0f, 1f))
    set(OFF)
    // Ran out long ago, while paused and the phone slept: the user has just
    // pressed play, so the music goes on.
    return Step(stop = playing && left > -LATE_MS)
  }

  companion object {
    const val OFF = 0
    const val END_OF_SONG = -1
    val CHOICES = listOf(15, 30, 45, 60, 90, END_OF_SONG)
    const val FADE_MS = 15_000L
    private const val LATE_MS = 5_000L

    /** For one button that steps through all choices (TV). */
    fun after(choice: Int): Int = CHOICES.getOrElse(CHOICES.indexOf(choice) + 1) { OFF }
  }
}
