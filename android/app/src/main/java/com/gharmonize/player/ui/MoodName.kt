package com.gharmonize.player.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import com.gharmonize.player.R

@Composable
fun moodName(preset: String): String = stringResource(when (preset) {
  "energizing" -> R.string.mood_energizing
  "workout" -> R.string.mood_workout
  "feel-good" -> R.string.mood_feel_good
  "relax" -> R.string.mood_relax
  "sad" -> R.string.mood_sad
  "romance" -> R.string.mood_romance
  "commute" -> R.string.mood_commute
  "party" -> R.string.mood_party
  "focus" -> R.string.mood_focus
  else -> R.string.mood_sleep
})
