package com.gharmonize.player.ui

import android.os.SystemClock
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp

/**
 * A list inside a bottom sheet. The sheet takes over whatever scrolling the
 * list has no use for, so scrolling back to the first row used to close it.
 * Here only a pull that starts at the top of a resting list moves the sheet;
 * a gesture that scrolled the list stays with the list until the finger lifts.
 */
fun Modifier.listInSheet(list: LazyListState): Modifier = composed {
  val minPull = with(LocalDensity.current) { 56.dp.toPx() }
  val guard = remember(list) { SheetListGuard({ !list.canScrollBackward }, minPull) }
  nestedScroll(guard).pointerInput(guard) {
    awaitEachGesture {
      awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
      guard.touched()
    }
  }
}

internal class SheetListGuard(
  private val atTop: () -> Boolean,
  private val minPull: Float,
  private val now: () -> Long = SystemClock::uptimeMillis,
) : NestedScrollConnection {
  private var pulls = false
  private var pulled = 0f
  private var movedAt = Long.MIN_VALUE / 2

  /** A finger went down. Quick flicks to the top come in a row: the one after the list arrived is still scrolling. */
  fun touched() {
    pulls = atTop() && now() - movedAt > SETTLE_MS
    pulled = 0f
  }

  override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
    if (consumed.y != 0f) {
      movedAt = now()
      pulls = false
    }
    if (available.y <= 0f) return Offset.Zero
    if (!pulls || source != NestedScrollSource.UserInput) return Offset(0f, available.y)
    pulled += available.y
    return Offset.Zero
  }

  // The sheet closes at the slightest speed: a short nudge must not count.
  override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity =
    if (pulls && pulled >= minPull) Velocity.Zero else Velocity(0f, available.y)

  private companion object { const val SETTLE_MS = 500L }
}
