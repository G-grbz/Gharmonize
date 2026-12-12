package com.gharmonize.player.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProgressStyleTest {
  @Test
  fun savedRingWorksAgainAfterReturningToClassicCover() {
    val saved = "ring"
    assertFalse(saved in availableProgressStyles(immersiveCover = true))
    assertEquals("classic", effectiveProgressStyle(saved, immersiveCover = true))
    assertTrue(saved in availableProgressStyles(immersiveCover = false))
    assertEquals(saved, effectiveProgressStyle(saved, immersiveCover = false))
  }

  @Test
  fun allLinearStylesAreAvailableForBothCovers() {
    for (style in availableProgressStyles(immersiveCover = true)) {
      assertEquals(style, effectiveProgressStyle(style, immersiveCover = true))
      assertEquals(style, effectiveProgressStyle(style, immersiveCover = false))
    }
  }
}
