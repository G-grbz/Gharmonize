import './modules/loadEnvironment.js';
import net from "node:net";
import express from 'express'
import multer from 'multer'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import { execFileSafe } from './modules/safeProcess.js'
import formatsRoute from './routes/formats.js'
import { getBinariesInfo, clearBinariesInfoCache } from './modules/binariesInfo.js';
import spotifyRoute from './routes/spotify.js'
import playlistRoute from './routes/playlist.js'
import ytliveDownloadListsRoute from './routes/ytliveDownloadLists.js'
import musicTextRoute from './routes/musicText.js'
import jobsRoute from './routes/jobs.js'
import downloadRoute from './routes/download.js'
import trackExtractorRoute from './routes/trackExtractor.js'
import retagRoute from './routes/retag.js'
import { sendError, sanitizeFilename } from './modules/utils.js'
import { assertSafeRemoteUrl, createTrustedProxyPredicate, decryptSecret } from './modules/security.js'
import { rateLimit } from './modules/rateLimit.js'
import discRouter from './routes/disc.js'
import { createPlayerGate, isPlayerEnabled } from './modules/player/gate.js'
import { resolveServerHost, isLoopbackHost } from './modules/serverHost.js'
import { getOwnershipTarget, queueOwnershipFix } from './modules/fsOwnership.js'
import { resolveRuntimeCacheDir } from './modules/runtimeEnvironment.js'
import { clearFfmpegCapsCache } from './modules/ffmpegCaps.js'
import { createToolsGate } from './modules/toolsGate.js'
import {
  FFMPEG_BIN,
  YTDLP_BIN,
  FFPROBE_BIN,
  MKVMERGE_BIN,
  MKVPROPEDIT_BIN,
  DENO_BIN,
  initializeDynamicBinaries,
  getDynamicBinariesStatus
} from './modules/binaries.js'

const defaultEnv = process.env.ENV_DEFAULT_PATH

const encryptedEnvKeys = [
  'SPOTIFY_CLIENT_SECRET',
  'DEEZER_ARL',
  'HOMEPAGE_WIDGET_KEY',
  'GHARMONIZE_PLAYER_TUNNEL_TOKEN'
]

for (const key of encryptedEnvKeys) {
  const value = String(process.env[key] || '').trim()

  if (!value.startsWith('enc:v1:')) continue

  try {
    process.env[key] = decryptSecret(value, key)
  } catch (error) {
    console.error(
      `[security] Could not decrypt ${key} after environment reload:`,
      error?.message || error
    )
  }
}

const BASE_DIR = process.env.DATA_DIR || process.cwd()
const UPLOAD_DIR = path.resolve(BASE_DIR, 'uploads')
const OUTPUT_DIR = path.resolve(BASE_DIR, 'outputs')
const TEMP_DIR = path.resolve(BASE_DIR, 'temp')
const CACHE_DIR = resolveRuntimeCacheDir()
const COOKIE_DIR = path.resolve(BASE_DIR, 'cookies')
const LOCAL_INPUTS_DIR = process.env.LOCAL_INPUT_DIR
  ? path.resolve(process.env.LOCAL_INPUT_DIR)
  : path.resolve(BASE_DIR, 'local-inputs')

process.on('gharmonize:binaries-updated', () => {
  clearBinariesInfoCache()
  clearFfmpegCapsCache()
})

const dynamicBinariesInitPromise = initializeDynamicBinaries()
  .then((result) => {
    queueOwnershipFix(CACHE_DIR, { recursive: true })
    return result
  })
  .catch((err) => {
    console.warn('⚠️ Dynamic binary init failed, fallback active:', err?.message || err)
    return null
  })

const settingsModule = await import('./modules/settings.js')
const settingsRoute = settingsModule.default
const { appAccessMiddleware } = settingsModule
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PUBLIC_DIR = path.join(__dirname, 'public')
const app = express()

// Forwarded headers are trusted only when proxy support is explicitly enabled AND
// the direct peer is in TRUSTED_PROXY_CIDRS.
function isTrustProxyEnabled(value = process.env.TRUST_PROXY) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase())
}

function applyTrustProxySetting() {
  const enabled = isTrustProxyEnabled()
  const configuredPredicate = createTrustedProxyPredicate(process.env.TRUSTED_PROXY_CIDRS)
  const loopbackPredicate = createTrustedProxyPredicate('127.0.0.0/8,::1/128')

  // Always trust a reverse proxy connected through this host's loopback interface.
  // A client connecting directly over LAN/WAN cannot spoof X-Forwarded-For because
  // its immediate socket peer is not loopback. TRUST_PROXY extends this trust to
  // explicitly configured proxy CIDRs (for example a Docker bridge proxy).
  const predicate = (ip) => loopbackPredicate(ip) || (enabled && configuredPredicate(ip))
  app.set('trust proxy', predicate)
  console.log(`🔐 Trust proxy: loopback enabled${enabled ? ' + configured trusted peers' : ''}`)
}

applyTrustProxySetting()
process.on('gharmonize:settings-updated', ({ updates } = {}) => {
  if (updates && (Object.prototype.hasOwnProperty.call(updates, 'TRUST_PROXY') || Object.prototype.hasOwnProperty.call(updates, 'TRUSTED_PROXY_CIDRS'))) {
    applyTrustProxySetting()
  }
})

for (const dir of [UPLOAD_DIR, OUTPUT_DIR, TEMP_DIR, LOCAL_INPUTS_DIR, CACHE_DIR, COOKIE_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

const ownershipTarget = getOwnershipTarget()
if (ownershipTarget) {
  console.log(`🔐 Ownership fix active → ${ownershipTarget.uid}:${ownershipTarget.gid}`)
  for (const dir of [UPLOAD_DIR, OUTPUT_DIR, TEMP_DIR, LOCAL_INPUTS_DIR, CACHE_DIR, COOKIE_DIR]) {
    queueOwnershipFix(dir, { recursive: true })
  }
}

const isElectron = !!process.versions.electron;
const isPackagedElectron =
  isElectron &&
  defaultEnv &&
  defaultEnv.includes('app.asar');

let rawCookiesEnv = process.env.YTDLP_COOKIES || '';

// Picks the most useful version line from mixed stdout/stderr output.
function pickVersionLine(toolName, stdout = '', stderr = '') {
  const lines = `${stdout || ''}\n${stderr || ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^\/tmp\/appimage_extracted/i.test(line))
    .filter((line) => !/^\/tmp\/\.mount_/i.test(line))

  const patterns = {
    'yt-dlp': /^\d{4}\.\d{2}\.\d{2}/,
    ffmpeg: /^ffmpeg version\s+/i,
    ffprobe: /^ffprobe version\s+/i,
    mkvmerge: /^mkvmerge v/i,
    mkvpropedit: /^mkvpropedit v/i,
    deno: /^deno\s+/i
  }

  const preferred = patterns[toolName]
  if (preferred) {
    const match = lines.find((line) => preferred.test(line))
    if (match) return match
  }

  if (toolName === 'mkvmerge' || toolName === 'mkvpropedit') {
    return ''
  }

  return lines[0] || ''
}

if (!rawCookiesEnv) {
  const cookieDir = COOKIE_DIR;

  try {
    fs.mkdirSync(cookieDir, { recursive: true });
  } catch (err) {
    console.warn('🍪 Cookie klasörü oluşturulamadı:', err.message);
  }

  process.env.YTDLP_COOKIES = path.join(cookieDir, 'cookies.txt');
  console.log('🍪 YTDLP_COOKIES (default → BASE_DIR/cookies):', process.env.YTDLP_COOKIES);
  console.log('🍪 Cookie file exists?:', fs.existsSync(process.env.YTDLP_COOKIES));
} else if (rawCookiesEnv.startsWith('./')) {
  process.env.YTDLP_COOKIES = path.join(BASE_DIR, rawCookiesEnv.slice(2));
  console.log('🍪 YTDLP_COOKIES (relative → BASE_DIR):', process.env.YTDLP_COOKIES);
  console.log('🍪 Cookie file exists?:', fs.existsSync(process.env.YTDLP_COOKIES));
}

// Handles check dependencies in application bootstrap and route wiring.
function checkDependencies() {
  return new Promise((resolve) => {
    const results = { ytDlp: false, ffmpeg: false, ffprobe: false, mkvmerge: false, mkvpropedit: false, deno: false }
    const checks = [
      {
        key: 'ytDlp',
        cmd: YTDLP_BIN,
        args: '--version',
        ok: (stdout, stderr) => !!pickVersionLine('yt-dlp', stdout, stderr),
        success: (stdout, stderr) =>
          `✅ yt-dlp OK (${YTDLP_BIN}) — ${pickVersionLine('yt-dlp', stdout, stderr)}`,
        failure: () => `❌ yt-dlp is NOT available at ${YTDLP_BIN}`
      },
      {
        key: 'ffmpeg',
        cmd: FFMPEG_BIN,
        args: '-version',
        ok: (stdout, stderr) => /ffmpeg version/i.test(`${stdout}\n${stderr}`),
        success: (stdout, stderr) => {
          const combined = `${stdout}\n${stderr}`
          const version = combined.match(/ffmpeg version (\S+)/)?.[1] || 'unknown'
          return `✅ ffmpeg OK (${FFMPEG_BIN}) — version ${version}`
        },
        failure: () => `❌ ffmpeg is NOT available at ${FFMPEG_BIN}`
      },
      {
        key: 'ffprobe',
        cmd: FFPROBE_BIN,
        args: '-version',
        ok: (stdout, stderr) => /ffprobe version/i.test(`${stdout}\n${stderr}`),
        success: (stdout, stderr) => {
          const combined = `${stdout}\n${stderr}`
          const version = combined.match(/ffprobe version (\S+)/)?.[1] || 'unknown'
          return `✅ ffprobe OK (${FFPROBE_BIN}) — version ${version}`
        },
        failure: () => `❌ ffprobe is NOT available at ${FFPROBE_BIN}`
      },
      {
        key: 'mkvmerge',
        cmd: MKVMERGE_BIN,
        args: '--version',
        ok: (stdout, stderr) => !!pickVersionLine('mkvmerge', stdout, stderr),
        success: (stdout, stderr) =>
          `✅ mkvmerge OK (${MKVMERGE_BIN}) — ${pickVersionLine('mkvmerge', stdout, stderr)}`,
        failure: () => `❌ mkvmerge is NOT available at ${MKVMERGE_BIN}`
      },
      {
        key: 'mkvpropedit',
        cmd: MKVPROPEDIT_BIN,
        args: '--version',
        ok: (stdout, stderr) => !!pickVersionLine('mkvpropedit', stdout, stderr),
        success: (stdout, stderr) =>
          `✅ mkvpropedit OK (${MKVPROPEDIT_BIN}) — ${pickVersionLine('mkvpropedit', stdout, stderr)}`,
        failure: () => `❌ mkvpropedit is NOT available at ${MKVPROPEDIT_BIN}`
      },
      {
        key: 'deno',
        cmd: DENO_BIN,
        args: '--version',
        ok: (stdout, stderr) => !!pickVersionLine('deno', stdout, stderr),
        success: (stdout, stderr) =>
          `✅ deno OK (${DENO_BIN}) — ${pickVersionLine('deno', stdout, stderr)}`,
        failure: () => `❌ deno is NOT available at ${DENO_BIN}`
      }
    ]

    Promise.all(checks.map((check) => new Promise((done) => {
      execFileSafe(check.cmd, check.args.split(' ').filter(Boolean), (error, stdout, stderr) => {
        const out = stdout || ''
        const errText = stderr || ''
        if (!error && check.ok(out, errText)) {
          results[check.key] = true
          console.log(check.success(out, errText))
        } else {
          console.log(check.failure())
        }
        done()
      })
    }))).then(() => resolve(results))
  })
}

// Runs startup diagnostics for application bootstrap and route wiring.
async function runStartupDiagnostics() {
  console.log('\n🔎 Startup Diagnostics')
  console.log('────────────────────────────────────────────────')

  console.log(`🍪 Cookies file: ${process.env.YTDLP_COOKIES || '(not set)'}`);

  const inDocker = fs.existsSync('/.dockerenv')
  console.log(`🧠 Node.js: ${process.version} (${process.platform}/${process.arch})`)
  console.log(`📦 Base Directory: ${BASE_DIR}`)
  console.log(`📂 Working Directory: ${process.cwd()}`)
  console.log(`🐳 Running Inside Docker: ${inDocker ? 'YES' : 'NO'}`)

  const execPromise = (cmd, args = []) =>
    new Promise((resolve) => {
      execFileSafe(cmd, args, (err, stdout, stderr) => {
        resolve({ err, stdout: stdout || '', stderr: stderr || '' })
      })
    })

  const bins = {
    'yt-dlp': YTDLP_BIN || 'yt-dlp',
    ffmpeg: FFMPEG_BIN || 'ffmpeg',
    ffprobe: FFPROBE_BIN || 'ffprobe',
    mkvmerge: MKVMERGE_BIN || 'mkvmerge',
    mkvpropedit: MKVPROPEDIT_BIN || 'mkvpropedit',
    deno: DENO_BIN || 'deno'
  }

  // Handles check bin in application bootstrap and route wiring.
  const checkBin = async (name, bin, args = '--version') => {
    const { err, stdout, stderr } = await execPromise(bin, args.split(' ').filter(Boolean))
    if (err) {
      console.log(`❌ ${name} NOT FOUND at ${bin}`)
      if (stderr.trim()) console.log(`   ↳ stderr: ${stderr.trim().split('\n')[0]}`)
      return
    }
    const versionLine = pickVersionLine(name, stdout, stderr)
    console.log(`✅ ${name} OK (${bin}) — ${versionLine || 'version output unavailable'}`)
  }

  console.log('\n🧩 Binary / Version Checks')
  console.log('────────────────────────────────────────────────')
  await checkBin('yt-dlp', bins['yt-dlp'])
  await checkBin('ffmpeg', bins.ffmpeg, '-version')
  await checkBin('ffprobe', bins.ffprobe, '-version')
  await checkBin('mkvmerge', bins.mkvmerge, '--version')
  await checkBin('mkvpropedit', bins.mkvpropedit, '--version')
  await checkBin('deno', bins.deno, '--version')

  console.log('\n🎛 FFmpeg Hardware Encoder Support')
  console.log('────────────────────────────────────────────────')

  const enc = await execPromise(bins.ffmpeg, ['-hide_banner', '-encoders'])
  if (enc.err) {
    console.log('⚠️  Unable to retrieve encoder list.')
  } else {
    const matches = enc.stdout.split('\n').filter((l) => /nvenc|qsv|vaapi/i.test(l))
    if (matches.length === 0) {
      console.log('ℹ️ No NVENC/QSV/VAAPI encoders found.')
    } else {
      console.log('✅ Hardware encoder lines:')
      matches.forEach((l) => console.log('   ' + l.trim()))
    }
  }

  console.log('\n🖥 VAAPI / GPU Check (vainfo)')
  console.log('────────────────────────────────────────────────')

  const vainfo = await execPromise('vainfo', [])
  if (vainfo.err) {
    console.log('ℹ️ vainfo unavailable or not supported.')
    if (vainfo.stderr.trim()) {
      console.log(`   ↳ ${vainfo.stderr.trim().split('\n').slice(0, 2).join(' / ')}`)
    }
  } else {
    console.log('✅ vainfo output:')
    vainfo.stdout.split('\n').slice(0, 5).forEach((l) => console.log('   ' + l))
  }

  console.log('\n✅ Diagnostics completed.')
  console.log('────────────────────────────────────────────────\n')
}

app.use(express.json({ limit: '10mb' }))

app.disable('x-powered-by')
app.use((req, res, next) => {
  const isHttps = Boolean(req.secure)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (isHttps) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self' https://www.youtube.com https://s.ytimg.com",
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
    "connect-src 'self' https://api.github.com https://*.spotify.com https://*.youtube.com https://music.youtube.com https://i.ytimg.com https://*.googlevideo.com",
    "worker-src 'self' blob:"
  ].join('; '))
  next()
})

// Subsonic apps (off by default). They sign in with every request and never use
// cookies, so web apps from another address may send them too.
const playerGate = createPlayerGate()
app.use('/rest', playerGate.rest)

// Same-origin browser requests get cookie auth; reject cross-site state changes.
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  if ((req.get('authorization') || '').startsWith('Bearer ')) return next()
  const origin = String(req.get('origin') || '').trim()
  if (!origin) return next()
  try {
    const parsed = new URL(origin)
    const expectedHost = String(req.get('host') || '').toLowerCase()
    if (parsed.host.toLowerCase() !== expectedHost) {
      return res.status(403).json({ error: { code: 'CROSS_SITE_REQUEST_BLOCKED', message: 'Cross-site state-changing request blocked' } })
    }
  } catch {
    return res.status(403).json({ error: { code: 'CROSS_SITE_REQUEST_BLOCKED', message: 'Invalid request origin' } })
  }
  next()
})

// Gharmonize Player (off by default). Mounted before the global API limiter and
// the app access policy because it has its own accounts, device tokens, network
// gate and media-aware rate limits. While disabled it only answers 404s.
app.use('/api/player', playerGate.middleware)
process.on('gharmonize:settings-updated', ({ updates } = {}) => {
  if (!updates) return
  if (Object.prototype.hasOwnProperty.call(updates, 'GHARMONIZE_PLAYER_ENABLED')) playerGate.sync()
  else if (['GHARMONIZE_PLAYER_LISTEN', 'GHARMONIZE_PLAYER_PORT', 'GHARMONIZE_PLAYER_REMOTE_ACCESS', 'GHARMONIZE_PLAYER_TUNNEL_MODE', 'GHARMONIZE_PLAYER_TUNNEL_TOKEN', 'GHARMONIZE_PLAYER_TUNNEL_URL'].some((key) => Object.prototype.hasOwnProperty.call(updates, key))) playerGate.refreshNetwork()
})
if (isPlayerEnabled()) playerGate.sync()

// Global API limiter protects filesystem, authorization, and expensive media endpoints.
app.use('/api', rateLimit(600, 60_000))

// Guard obvious remote URL inputs against SSRF. Set GHARMONIZE_ALLOW_PRIVATE_URLS=1 only for intentional LAN media sources.
app.use('/api', async (req, res, next) => {
  try {
    const candidates = []
    const add = (value) => { if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) candidates.push(value.trim()) }
    add(req.query?.url); add(req.query?.sourceUrl); add(req.body?.url); add(req.body?.sourceUrl)
    if (Array.isArray(req.body?.urls)) req.body.urls.slice(0, 100).forEach(add)
    for (const value of candidates) await assertSafeRemoteUrl(value)
    next()
  } catch (error) {
    res.status(400).json({ error: { code: 'UNSAFE_REMOTE_URL', message: error.message } })
  }
})

// classic | ytlive | player. The player is only chosen while it is enabled;
// otherwise the classic interface opens.
function getSelectedFrontendUi() {
  const value = String(process.env.FRONTEND_UI || '').trim().toLowerCase()
  if (value === 'ytlive') return 'ytlive'
  if (value === 'player' && isPlayerEnabled(process.env)) return 'player'
  return 'classic'
}

// Custom Gharmonize rateLimit middleware is applied on this route.
app.get('/', rateLimit(120, 60_000), (_req, res, next) => {
  const selectedUi = getSelectedFrontendUi()
  if (selectedUi === 'player') return res.redirect(302, '/player/')
  const fileName = selectedUi === 'ytlive' ? 'ytlive.html' : 'index.html'

  res.sendFile(fileName, { root: PUBLIC_DIR }, (err) => {
    if (err) next(err)
  })
})

app.use(express.static(PUBLIC_DIR))

// Enforce the configured application access policy on every dynamic route.
// Static assets remain reachable so the browser can render the login/approval gate.
app.use(appAccessMiddleware)

// The page is usable while the tools are being downloaded; only requests that
// need them are held back.
app.use('/api', createToolsGate({ getStatus: getDynamicBinariesStatus, startup: dynamicBinariesInitPromise }))

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) =>
    cb(null, `${crypto.randomBytes(8).toString('hex')}_${sanitizeFilename(path.basename(file.originalname || 'upload.bin')) || 'upload.bin'}`)
})
export const upload = multer({
  storage,
  limits: { fileSize: 1000 * 1024 * 1024 }
})

app.use(formatsRoute)
app.use(spotifyRoute)
app.use(playlistRoute)
app.use(ytliveDownloadListsRoute)
app.use(musicTextRoute)
app.use(jobsRoute)
app.use(trackExtractorRoute)
app.use(retagRoute)
app.use(discRouter)
app.use(downloadRoute)
app.use('/api', settingsRoute)

// Custom Gharmonize rateLimit middleware is applied on this route.
app.get('/api/version', rateLimit(120, 60_000), (req, res) => {
  try {
    const packagePath = path.resolve(__dirname, 'package.json');
    const packageData = JSON.parse(fs.readFileSync(packagePath, 'utf8'));

    res.json({
      version: packageData.version,
      name: packageData.name
    });
  } catch (error) {
    console.error('Package.json could not be read:', error);
    res.json({
      version: '1.2.0',
      name: 'Gharmonize'
    });
  }
});

app.get('/api/binaries', async (req, res) => {
  try {
    const info = await getBinariesInfo();
    res.json(info);
  } catch (err) {
    console.error('Binaries info error:', err);
    res.status(500).json({
      error: 'BINARIES_INFO_FAILED',
      message: err.message || 'Binaries info failed'
    });
  }
});

app.get('/api/binaries/status', (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(getDynamicBinariesStatus());
  } catch (err) {
    console.error('Binaries status error:', err);
    res.status(500).json({
      error: 'BINARIES_STATUS_FAILED',
      message: err.message || 'Binaries status failed'
    });
  }
});

// "Check again" in the tool setup window. It only fetches what is missing, so
// it needs no administrator: on a first start nobody is signed in yet.
app.post('/api/binaries/retry', rateLimit(6, 60_000), (_req, res) => {
  const status = getDynamicBinariesStatus()
  const started = !status.active && status.missing.length > 0
  if (started) {
    initializeDynamicBinaries().catch((err) => console.warn('⚠️ Tool check failed:', err?.message || err))
  }
  res.status(202).json({ ok: true, started })
})

app.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return sendError(res, 'INTERNAL', 'File too large', 413)
  }
  if (err) {
    console.error('Unhandled error:', err)
    return sendError(res, 'INTERNAL', err.message || 'Internal server error', 500)
  }
  next()
})

const PORT = Number(process.env.PORT || 5174)
let HOST = resolveServerHost(process.env)

const logListenError = (err) => console.error('❌ [server] listen error:', err)
let server = app.listen(PORT, HOST, () => {
  console.log(`🚀 Server running at http://${HOST}:${PORT}`)
  console.log(`📁 Base Directory: ${BASE_DIR}`)
  console.log(`📁 Uploads: ${UPLOAD_DIR}`)
  console.log(`📁 Outputs: ${OUTPUT_DIR}`)
  console.log(`📁 Temp: ${TEMP_DIR}`)
  console.log(`📁 Local Inputs: ${LOCAL_INPUTS_DIR}`)
})
server.on('error', logListenError)

// Settings can switch the listen address (this computer <-> home network)
// without a restart. The old socket is closed first (both use the same port);
// if the new address cannot be bound, the previous one is restored.
let rebindChain = Promise.resolve()
function rebindMainServer(nextHost) {
  rebindChain = rebindChain.then(() => new Promise((resolve) => {
    if (!nextHost || nextHost === HOST) return resolve()
    const previous = server
    const previousHost = HOST
    previous.off('error', logListenError)
    previous.close()
    previous.closeIdleConnections?.()
    const attempt = (host, fallbackHost) => {
      const candidate = app.listen(PORT, host)
      candidate.once('listening', () => {
        candidate.on('error', logListenError)
        server = candidate
        HOST = host
        // Fell back: keep Settings showing the address that is really in use.
        if (host !== nextHost) process.env.GHARMONIZE_HOST = host
        console.log(`🔁 Server now listening at http://${host}:${PORT}`)
        // Narrowing to this computer: drop connections still open from the network.
        if (isLoopbackHost(host)) setTimeout(() => previous.closeAllConnections?.(), 1500).unref?.()
        resolve()
      })
      candidate.once('error', (err) => {
        console.error(`❌ [server] could not listen on ${host}:${PORT}:`, err?.message || err)
        if (fallbackHost) attempt(fallbackHost, null)
        else resolve()
      })
    }
    // Give the settings response a moment to reach the browser first.
    setTimeout(() => attempt(nextHost, previousHost), 300)
  }))
  return rebindChain
}
process.on('gharmonize:settings-updated', ({ updates } = {}) => {
  if (updates && Object.prototype.hasOwnProperty.call(updates, 'GHARMONIZE_HOST')) rebindMainServer(resolveServerHost(process.env))
})

setImmediate(async () => {
  try {
    const binaryStatus = getDynamicBinariesStatus()
    if (binaryStatus?.webEnabled) {
      console.log('⏳ Waiting for runtime binary initialization before startup diagnostics...')
    }

    await dynamicBinariesInitPromise

    const results = await checkDependencies()
    console.log('⚠️ Dependency Status:')
    console.log(`   ${results.ytDlp ? '✅' : '❌'} yt-dlp`)
    console.log(`   ${results.ffmpeg ? '✅' : '❌'} ffmpeg`)
    console.log(`   ${results.ffprobe ? '✅' : '❌'} ffprobe`)
    console.log(`   ${results.mkvmerge ? '✅' : '❌'} mkvmerge`)
    console.log(`   ${results.mkvpropedit ? '✅' : '❌'} mkvpropedit`)
    console.log(`   ${results.deno ? '✅' : '❌'} deno`)

    await runStartupDiagnostics()
  } catch (e) {
    console.error('⚠️ Startup checks failed:', e?.message || e)
  }
})
