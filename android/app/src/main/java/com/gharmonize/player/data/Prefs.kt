package com.gharmonize.player.data

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Small persistent settings store (app-private SharedPreferences). */
class Prefs internal constructor(private val sp: android.content.SharedPreferences) {
  constructor(context: Context) : this(context.getSharedPreferences("gharmonize_player", Context.MODE_PRIVATE))

  /** Server base URLs in preference order (home network first, Tailscale next…). */
  var servers: List<String>
    get() = runCatching {
      val arr = JSONArray(sp.getString("servers", "[]"))
      (0 until arr.length()).map { arr.getString(it) }
    }.getOrDefault(emptyList())
    set(value) = sp.edit().putString("servers", JSONArray(value.distinct()).toString()).apply()

  var lastGoodServer: String?
    get() = sp.getString("last_good_server", null)
    set(value) = sp.edit().putString("last_good_server", value).apply()

  var token: String?
    get() = sp.getString("token", null)
    set(value) = sp.edit().putString("token", value).apply()

  var serverName: String
    get() = sp.getString("server_name", "Gharmonize Player") ?: "Gharmonize Player"
    set(value) = sp.edit().putString("server_name", value).apply()

  var userJson: JSONObject?
    get() = sp.getString("user", null)?.let { runCatching { JSONObject(it) }.getOrNull() }
    set(value) = sp.edit().putString("user", value?.toString()).apply()

  /** Seconds the end of a song overlaps the next one (0 = off). */
  var crossfadeSeconds: Int
    get() = sp.getInt("crossfade_seconds", 0)
    set(value) = sp.edit().putInt("crossfade_seconds", value.coerceIn(0, 12)).apply()

  /** Highest server notification already shown on this phone. */
  var lastNotificationId: Long
    get() = sp.getLong("last_notification_id", 0L)
    set(value) = sp.edit().putLong("last_notification_id", value).apply()

  /** Quality of songs saved on the phone (same choices as streaming). */
  var offlineQuality: String
    get() = sp.getString("offline_quality", "high") ?: "high"
    set(value) = sp.edit().putString("offline_quality", value).apply()

  /** Save songs on the phone only on Wi-Fi / unmetered networks. */
  var offlineWifiOnly: Boolean
    get() = sp.getBoolean("offline_wifi_only", false)
    set(value) = sp.edit().putBoolean("offline_wifi_only", value).apply()

  /** Streaming quality on Wi-Fi / unmetered networks. */
  var qualityWifi: String
    get() = sp.getString("quality_wifi", "original") ?: "original"
    set(value) = sp.edit().putString("quality_wifi", value).apply()

  /** Streaming quality on mobile data / metered networks. */
  var qualityMobile: String
    get() = sp.getString("quality_mobile", "normal") ?: "normal"
    set(value) = sp.edit().putString("quality_mobile", value).apply()

  /** "system" | "dark" | "light" */
  var theme: String
    get() = sp.getString("theme", "system") ?: "system"
    set(value) = sp.edit().putString("theme", value).apply()

  /** Ready-made TV theme (see tv/TvThemes.kt). */
  var tvTheme: String
    get() = sp.getString("tv_theme", "classic") ?: "classic"
    set(value) = sp.edit().putString("tv_theme", value).apply()

  /** TV home rows: chosen order / visibility, and the rows seen (JSON). */
  var tvHomeRows: String?
    get() = sp.getString("tv_home_rows", null)
    set(value) = sp.edit().putString("tv_home_rows", value).apply()
  var tvHomeCatalog: String?
    get() = sp.getString("tv_home_catalog", null)
    set(value) = sp.edit().putString("tv_home_catalog", value).apply()

  /** Android TV home-screen channels: what was published (skip unchanged), ask-once flags. */
  var tvChannelState: String?
    get() = sp.getString("tv_channel_state", null)
    set(value) = sp.edit().putString("tv_channel_state", value).apply()
  var tvAskedChannels: String?
    get() = sp.getString("tv_asked_channels", null)
    set(value) = sp.edit().putString("tv_asked_channels", value).apply()

  /** Lyrics shown beside the TV player. */
  var tvLyrics: Boolean
    get() = sp.getBoolean("tv_lyrics", false)
    set(value) = sp.edit().putBoolean("tv_lyrics", value).apply()

  /** Accent colour key (see ui/Theme.kt ACCENTS). */
  var accent: String
    get() = sp.getString("accent", "blue") ?: "blue"
    set(value) = sp.edit().putString("accent", value).apply()

  /** Player colour remembered for the dark theme (see ui/Theme.kt PALETTES). */
  var paletteDark: String
    get() = sp.getString("palette_dark", null) ?: legacyPalette(dark = true) ?: "navy"
    set(value) = sp.edit().putString("palette_dark", value).apply()

  /** Player colour remembered for the light theme. */
  var paletteLight: String
    get() = sp.getString("palette_light", null) ?: legacyPalette(dark = false) ?: "light"
    set(value) = sp.edit().putString("palette_light", value).apply()

  // Before 2.0.1 a single "palette" was stored; it belongs to its own base.
  private fun legacyPalette(dark: Boolean): String? {
    val old = sp.getString("palette", null) ?: return null
    val isDark = old in setOf("navy", "oled", "deepsea", "forest", "plum", "graphite", "wine")
    return old.takeIf { isDark == dark }
  }

  var coverStyle: String
    get() = sp.getString("cover_style", "classic") ?: "classic"
    set(value) = sp.edit().putString("cover_style", value).apply()

  /** Now playing progress style, validated against PROGRESS_STYLES by the UI. */
  var progressStyle: String
    get() = sp.getString("progress_style", "ring") ?: "ring"
    set(value) = sp.edit().putString("progress_style", value).apply()

  /** Keep playing similar library songs when the queue ends. */
  var autoplay: Boolean
    get() = sp.getBoolean("autoplay", true)
    set(value) = sp.edit().putBoolean("autoplay", value).apply()

  /** Volume arc on the right of the round cover (drag along it). */
  var coverVolume: Boolean
    get() = sp.getBoolean("cover_volume", true)
    set(value) = sp.edit().putBoolean("cover_volume", value).apply()

  // ---- equalizer ----
  private var outputKey = ""
  private fun audioKey(key: String) = outputKey + key

  // The original preferences remain the shared default. Only explicit opt-in
  // copies them to a dedicated device profile.
  fun useOutput(key: String): Boolean {
    outputKey = if (key.isNotEmpty() && sp.getBoolean("remember.$key", false)) "audio.$key." else ""
    return outputKey.isNotEmpty()
  }

  fun rememberOutput(key: String, remember: Boolean) {
    require(key.isNotEmpty())
    val edit = sp.edit().putBoolean("remember.$key", remember)
    if (remember) {
      val prefix = "audio.$key."
      edit.putBoolean(prefix + "eq_enabled", eqEnabled).putString(prefix + "eq_preset", eqPreset)
        .putString(prefix + "eq_gains", sp.getString(audioKey("eq_gains"), "[]"))
        .putBoolean(prefix + "eq_auto_preamp", eqAutoPreamp).putFloat(prefix + "eq_preamp", eqPreamp)
        .putString(prefix + "auto_eq_profile", autoEqProfile).putString(prefix + "parametric", parametric)
        .putBoolean(prefix + "peq_enabled", peqEnabled)
        .putString(prefix + "spatial", spatial).putInt(prefix + "spatial_intensity", spatialIntensity)
        .putString(prefix + "replay", replay).putString(prefix + "crossfeed", crossfeed)
    }
    edit.apply()
    useOutput(key)
  }

  // Answered once per Bluetooth or USB output whose type Android cannot tell.
  fun isHeadphones(key: String) = key.isNotEmpty() && sp.getBoolean("headphones.$key", false)
  fun setHeadphones(key: String, value: Boolean) = sp.edit().putBoolean("headphones.$key", value).apply()

  var peqEnabled: Boolean
    get() = sp.getBoolean(audioKey("peq_enabled"), true)
    set(value) = sp.edit().putBoolean(audioKey("peq_enabled"), value).apply()

  var parametric: String?
    get() = sp.getString(audioKey("parametric"), null)
    set(value) = sp.edit().putString(audioKey("parametric"), value).apply()

  var replay: String?
    get() = sp.getString(audioKey("replay"), null)
    set(value) = sp.edit().putString(audioKey("replay"), value).apply()

  var spatial: String?
    get() = sp.getString(audioKey("spatial"), null)
    set(value) = sp.edit().putString(audioKey("spatial"), value).apply()

  var spatialIntensity: Int
    get() = sp.getInt(audioKey("spatial_intensity"), 70).coerceIn(0, 100)
    set(value) = sp.edit().putInt(audioKey("spatial_intensity"), value.coerceIn(0, 100)).apply()

  var crossfeed: String?
    get() = sp.getString(audioKey("crossfeed"), null)
    set(value) = sp.edit().putString(audioKey("crossfeed"), value).apply()

  var rememberedBypass: Boolean
    get() = outputKey.isNotEmpty() && sp.getBoolean(audioKey("bypass"), false)
    set(value) { if (outputKey.isNotEmpty()) sp.edit().putBoolean(audioKey("bypass"), value).apply() }

  var autoEqProfile: String?
    get() = sp.getString(audioKey("auto_eq_profile"), null)
    set(value) = sp.edit().putString(audioKey("auto_eq_profile"), value).apply()

  val eqEnabled: Boolean
    get() = sp.getBoolean(audioKey("eq_enabled"), false)

  val eqPreset: String
    get() = sp.getString(audioKey("eq_preset"), "flat") ?: "flat"

  val eqGains: FloatArray
    get() = runCatching {
      val arr = JSONArray(sp.getString(audioKey("eq_gains"), "[]"))
      FloatArray(arr.length()) { arr.getDouble(it).toFloat() }
    }.getOrDefault(FloatArray(0))

  val eqAutoPreamp: Boolean
    get() = sp.getBoolean(audioKey("eq_auto_preamp"), true)

  val eqPreamp: Float
    get() = sp.getFloat(audioKey("eq_preamp"), 0f)

  fun saveGraphic(enabled: Boolean, gains: FloatArray, auto: Boolean, preamp: Float, preset: String) {
    val values = JSONArray()
    gains.forEach { values.put(it.toDouble()) }
    sp.edit().putBoolean(audioKey("eq_enabled"), enabled)
      .putString(audioKey("eq_gains"), values.toString())
      .putBoolean(audioKey("eq_auto_preamp"), auto)
      .putFloat(audioKey("eq_preamp"), preamp)
      .putString(audioKey("eq_preset"), preset).apply()
  }

  val signedIn: Boolean get() = !token.isNullOrBlank() && servers.isNotEmpty()

  fun signOut() {
    sp.edit().remove("token").remove("user").apply()
  }
}
