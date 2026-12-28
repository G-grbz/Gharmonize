package com.gharmonize.player.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollSource.Companion.SideEffect
import androidx.compose.ui.input.nestedscroll.NestedScrollSource.Companion.UserInput
import androidx.compose.ui.unit.Velocity
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

/** What is left for the sheet: 0 = it stays where it is. */
class SheetListTest {
  private var top = true
  private var time = 10_000L
  private val guard = SheetListGuard({ top }, minPull = 100f, now = { time })

  private fun drag(list: Float, rest: Float, source: androidx.compose.ui.input.nestedscroll.NestedScrollSource = UserInput) =
    rest - guard.onPostScroll(Offset(0f, list), Offset(0f, rest), source).y
  private fun fling(speed: Float) = runBlocking { speed - guard.onPostFling(Velocity.Zero, Velocity(0f, speed)).y }

  @Test fun pullFromTheTopClosesTheSheet() {
    guard.touched()
    assertEquals(150f, drag(0f, 150f))
    assertEquals(900f, fling(900f))
  }

  @Test fun shortNudgeAtTheTopDoesNot() {
    guard.touched()
    drag(0f, 40f)
    assertEquals(0f, fling(900f))
  }

  @Test fun scrollingBackToTheTopStaysWithTheList() {
    top = false
    guard.touched()
    assertEquals(0f, drag(200f, 0f))
    top = true
    assertEquals(0f, drag(30f, 60f))
    assertEquals(0f, drag(0f, 300f))
    assertEquals(0f, fling(4000f))
  }

  @Test fun upAndDownInOneGestureStaysWithTheList() {
    guard.touched()
    drag(-80f, 0f)
    drag(80f, 0f)
    assertEquals(0f, drag(0f, 200f))
    assertEquals(0f, fling(2000f))
  }

  @Test fun nextFlickRightAfterArrivingStillScrolls() {
    top = false
    guard.touched()
    drag(200f, 0f, SideEffect)
    top = true
    time += 200
    guard.touched()
    assertEquals(0f, drag(0f, 300f))
    time += 1000
    guard.touched()
    assertEquals(300f, drag(0f, 300f))
  }
}
