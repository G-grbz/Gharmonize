// Rules for the download / file name / update switches offered in Settings.
// Kept free of side effects so they can be tested on their own.

export const TOOL_UPDATES_KEY = 'GHARMONIZE_WEB_BINARIES'
export const TOOL_UPDATES_DOCKER_KEY = 'GHARMONIZE_WEB_BINARIES_IN_DOCKER'

const SWITCH_DEFAULTS = {
  APPLE_TAG_FALLBACK: '1',
  RETAG_ONLINE_METADATA: '1',
  GHARMONIZE_UPDATE_CHECK: '1',
  [TOOL_UPDATES_KEY]: '1',
  [TOOL_UPDATES_DOCKER_KEY]: '0'
}
const TEMPLATE_KEYS = new Set(['FILENAME_TEMPLATE', 'FILENAME_TEMPLATE_VIDEO'])
const TEMPLATE_FIELD = /%\(([a-z_]+)(?:\|([a-z_]+))?\)s/g

export const RULED_SETTING_KEYS = Object.freeze([
  ...Object.keys(SWITCH_DEFAULTS), 'YTDLP_AUDIO_LIMIT_RATE', 'YTDLP_FRAGMENT_CONCURRENCY', ...TEMPLATE_KEYS
])

// Whether Gharmonize downloads and updates yt-dlp, FFmpeg… by itself. Outside
// Docker this is on unless switched off; in Docker it has its own switch.
export function areWebBinariesEnabled(env = process.env, { inDocker = false } = {}) {
  return inDocker
    ? env[TOOL_UPDATES_DOCKER_KEY] === '1' || env[TOOL_UPDATES_KEY] === '1'
    : env[TOOL_UPDATES_KEY] !== '0'
}

// Value shown in Settings for what is stored (unset and invalid → default).
export function describeRuledSetting(key, value) {
  const raw = String(value ?? '').trim()
  if (key in SWITCH_DEFAULTS) return raw === '0' || raw === '1' ? raw : SWITCH_DEFAULTS[key]
  // The shipped default is so high that it means "no limit".
  if (key === 'YTDLP_AUDIO_LIMIT_RATE') return raw === '999999500K' ? '' : raw
  return raw
}

// Checks a value coming from Settings; empty means the built-in default.
export function normalizeRuledSetting(key, value) {
  const raw = String(value ?? '').trim()
  if (key in SWITCH_DEFAULTS) return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase()) ? '1' : '0'
  if (!raw) return ''
  if (key === 'YTDLP_AUDIO_LIMIT_RATE') {
    if (!/^\d{1,9}(\.\d{1,3})?[KMG]?$/i.test(raw) || !(parseFloat(raw) > 0)) {
      throw new Error(`${key} must look like 500K or 2M, or be empty for no limit.`)
    }
    return raw.toUpperCase()
  }
  if (key === 'YTDLP_FRAGMENT_CONCURRENCY') {
    if (!/^\d{1,2}$/.test(raw) || Number(raw) < 1 || Number(raw) > 16) {
      throw new Error(`${key} must be an integer between 1 and 16.`)
    }
    return String(Number(raw))
  }
  if (TEMPLATE_KEYS.has(key)) {
    const fields = [...raw.matchAll(TEMPLATE_FIELD)].flatMap((m) => [m[1], m[2]])
    // Without the title every song of an artist would get the same file name.
    if (!fields.includes('title') && !fields.includes('track')) {
      throw new Error(`${key} must contain %(title)s or %(track|title)s.`)
    }
    const rest = raw.replace(TEMPLATE_FIELD, '')
    if (raw.length > 200 || /[\\/%:*?"<>|\x00-\x1f]/.test(rest)) {
      throw new Error(`${key} is too long or contains characters that are not allowed in file names.`)
    }
    return raw
  }
  return raw
}
