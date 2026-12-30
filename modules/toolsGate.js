// Decides what the interface may already do while FFmpeg, MKVToolNix, yt-dlp and
// Deno are still being prepared. Everything not listed here needs the tools.
import { sendError } from './utils.js'

const ALWAYS = [
  /^\/binaries\/(?:status|retry)$/,
  /^\/(?:access|auth)\//,
  /^\/settings(?:\/|$)/,
  /^\/(?:ui-config|version|formats|homepage|local-files)$/,
  /^\/outputs\//
]
const READ_ONLY = [
  /^\/jobs(?:\/[^/]+(?:\/timing)?)?$/,
  /^\/queue\/status$/,
  /^\/stream(?:\/[^/]+)?$/,
  /^\/retag\/directories$/,
  /^\/ytlive\/download-lists$/
]

export function requiresTools(method, pathname) {
  if (ALWAYS.some((re) => re.test(pathname))) return false
  if (method === 'GET' || method === 'HEAD') return !READ_ONLY.some((re) => re.test(pathname))
  return !(method === 'POST' && /^\/jobs\/[^/]+\/cancel$/.test(pathname))
}

// startup resolves when the first check of the tools has ended. Tools that are
// only checked for updates are worth a short wait; missing ones are not.
export function createToolsGate({ getStatus, startup, waitMs = 20_000 }) {
  let starting = true
  const settled = Promise.resolve(startup).catch(() => {}).then(() => { starting = false })

  return async (req, res, next) => {
    if (!requiresTools(req.method, req.path)) return next()
    let status = getStatus()
    if (!status.active) return next()
    if (!status.missing.length && starting) {
      let timer
      await Promise.race([settled, new Promise((resolve) => { timer = setTimeout(resolve, waitMs) })])
      clearTimeout(timer)
      status = getStatus()
    }
    if (!status.active || (!status.missing.length && !starting)) return next()
    res.set('Cache-Control', 'no-store')
    return sendError(res, 'TOOLS_NOT_READY', 'The required tools are still being prepared. Please try again when they are ready.', 503, { missing: status.missing })
  }
}
