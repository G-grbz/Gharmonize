import { app, BrowserWindow, Menu, shell, dialog, session, ipcMain, clipboard, Notification, Tray, powerMonitor, nativeImage, nativeTheme } from 'electron'
import './runtimeEnvironment.mjs';
import { createTrayIconManager, normalizeTrayIconMode, TRAY_ICON_MODES } from './trayIcon.mjs';
import { startDesktopServer } from './desktopServer.mjs';
import { integrateAppImage } from './linuxDesktopIntegration.mjs';
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import {
  FFMPEG_BIN,
  FFPROBE_BIN,
  MKVMERGE_BIN,
  YTDLP_BIN,
  DENO_BIN,
  initializeDynamicBinaries,
  getDynamicBinariesStatus
} from '../modules/binaries.js';
import { isSafeExternalUrl } from '../modules/security.js';
import { execFileSafe } from '../modules/safeProcess.js';
import { resolveOutputsLocation } from '../modules/runtimeEnvironment.js';

const execFileAsync = promisify(execFileSafe);
const HOST = '127.0.0.1'
const APP_DISPLAY_NAME = 'Gharmonize';
const LINUX_DESKTOP_ID = 'gharmonize';
const LINUX_DESKTOP_FILE = `${LINUX_DESKTOP_ID}.desktop`;
let PORT = process.env.PORT || '5174'
const DESKTOP_BRIDGE_TOKEN = process.env.GHARMONIZE_DESKTOP_TOKEN || crypto.randomUUID();
process.env.GHARMONIZE_DESKTOP_TOKEN = DESKTOP_BRIDGE_TOKEN;

app.setName(APP_DISPLAY_NAME);
if (process.platform === 'linux') {
  // Keep Chromium's Wayland app_id/X11 WM_CLASS aligned with gharmonize.desktop.
  app.commandLine.appendSwitch('class', LINUX_DESKTOP_ID);
  app.setDesktopName?.(LINUX_DESKTOP_FILE);

  const requestedOzonePlatform = String(process.env.GHARMONIZE_OZONE_PLATFORM || '').trim().toLowerCase();
  if (['x11', 'wayland'].includes(requestedOzonePlatform)) {
    app.commandLine.appendSwitch('ozone-platform', requestedOzonePlatform);
    console.log(`[display] using requested Ozone platform: ${requestedOzonePlatform}`);
  }

  const hardwareAccelerationSetting = String(
    process.env.GHARMONIZE_DISABLE_HARDWARE_ACCELERATION || ''
  ).trim().toLowerCase();
  const explicitlyDisabled = ['1', 'true', 'yes', 'on'].includes(hardwareAccelerationSetting);
  if (explicitlyDisabled) {
    // Keep an opt-out for drivers with rendering problems, but do not disable
    // GPU compositing for every AppImage: software painting makes scrolling
    // expensive even when there is no application work running.
    // This setting is independent of the separate FFmpeg/NVENC process.
    app.disableHardwareAcceleration();
    console.log('[display] Chromium hardware acceleration disabled by explicit configuration');
  } else {
    console.log('[display] Chromium hardware acceleration left enabled (automatic GPU selection)');
  }
}

const TRACK_EXTRACTOR_VIDEO_EXTS = new Set([
  '.mkv',
  '.mk3d',
  '.webm',
  '.mp4',
  '.m4v',
  '.mov',
  '.avi',
  '.ts',
  '.m2ts',
  '.mts',
  '.mpg',
  '.mpeg',
  '.wmv'
]);
const TRACK_EXTRACTOR_SHELL_INTEGRATION_ENV = 'TRACK_EXTRACTOR_SHELL_INTEGRATION';
const TRACK_EXTRACTOR_CONTEXT_MENU_ASSOCIATIONS = [
  'video',
  ...Array.from(TRACK_EXTRACTOR_VIDEO_EXTS)
];

let tray = null;
let trayMenu = null;
let trayIconManager = null;
let creatingTrayPromise = null;
let mainWindowRef = null;
let keepAliveInTray = false;
let isQuitting = false;
let isHidingToTray = false;
let creatingWindowPromise = null;
let showOnWindowReady = false;
let windowShowRequestSerial = 0;
let lastTrayToggleAt = 0;
let rendererTrackExtractorReady = false;
let pendingTrackExtractorFiles = [];
let windowRecoveryInProgress = false;
let rendererCreationDeferred = process.argv.includes('--hidden');
const windowsBeingReplaced = new WeakSet();
const unresponsiveWindows = new WeakSet();

// Cleans up windows run entries for the Electron runtime bridge.
async function cleanupWindowsRunEntries() {
  if (process.platform !== 'win32') return;
  const suspectNames = [
    'com.gharmonize.app',
    'Gharmonize',
    'Gharmonize Desktop',
    'Gharmonize.exe'
  ];

  const keepName = 'electron.app.Gharmonize';

  for (const name of suspectNames) {
    if (name === keepName) continue;
    try {
      await execFileAsync('reg', [
        'delete',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
        '/v',
        name,
        '/f'
      ], { windowsHide: true });
      console.log('[autostart] deleted Run entry:', name);
    } catch {
    }
  }
}

// Creates window once for the Electron runtime bridge.
function createWindowOnce(options = {}) {
  if (mainWindowRef && !mainWindowRef.isDestroyed()) return mainWindowRef;
  if (creatingWindowPromise) return creatingWindowPromise;
  creatingWindowPromise = Promise.resolve().then(() => {
    const win = createWindow(options);
    mainWindowRef = win;
    return win;
  }).finally(() => {
    creatingWindowPromise = null;
  });
  return creatingWindowPromise;
}

// Replaces a wedged Chromium surface without restarting the local server or
// interrupting downloads/conversions that run in Electron's main process.
function replaceMainWindow(win, reason, { forceShow = Boolean(win?.isVisible?.() && !win?.isMinimized?.()) } = {}) {
  if (windowRecoveryInProgress || !win || win.isDestroyed()) return;
  windowRecoveryInProgress = true;

  let bounds = null;
  let wasMaximized = false;
  try {
    bounds = win.getBounds();
    wasMaximized = win.isMaximized();
  } catch {}

  console.error(`[window] replacing unresponsive window after ${reason}`);

  try {
    const replacement = createWindow({ forceShow, restoreBounds: bounds, wasMaximized });
    mainWindowRef = replacement;
    windowsBeingReplaced.add(win);
    win.destroy();

    let recoveryTimeout = null;
    let recoverySettled = false;
    const finishRecovery = () => {
      if (recoverySettled) return;
      recoverySettled = true;
      clearTimeout(recoveryTimeout);
      windowRecoveryInProgress = false;
      if (mainWindowRef === replacement) console.log('[window] replacement window is ready');
    };
    replacement.webContents.once('did-finish-load', finishRecovery);
    replacement.once('closed', finishRecovery);
    recoveryTimeout = setTimeout(finishRecovery, 15000);
  } catch (error) {
    windowRecoveryInProgress = false;
    console.error('[window] replacement failed:', error?.stack || error?.message || error);
  }
}

// Only release a window that has never been shown. Once the user has opened the
// UI, destroying its renderer would discard the current page, forms and lists.
function parkMainWindow(win, reason) {
  if (!win || win.isDestroyed() || !tray) return;
  rendererCreationDeferred = true;
  if (mainWindowRef === win) mainWindowRef = null;
  windowsBeingReplaced.add(win);
  win.destroy();
  console.log(`[window] renderer released after ${reason}`);
}

// Hiding already removes the surface from the dock and backgrounds its page.
// Do not minimize first: a long-hidden Wayland renderer can remain stuck in
// Chromium's minimized state when the tray restores the same window.
function hideMainWindowToTray(win) {
  if (!win || win.isDestroyed() || !tray) return false;
  try {
    windowShowRequestSerial += 1;
    try { win.setAlwaysOnTop(false); } catch {}
    win.hide();
    return true;
  } catch (error) {
    console.error('[window] could not hide to tray:', error);
    return false;
  }
}

// Resolves tray icon for the Electron runtime bridge.
function resolveTrayIcon() {
  if (!app.isPackaged) {
    return process.platform === 'win32'
      ? path.join(process.cwd(), 'build', 'icon.ico')
      : path.join(process.cwd(), 'build', 'icon.png');
  }

  return process.platform === 'win32'
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(process.resourcesPath, 'icon.png');
}

// Electron 43.x currently has a Linux StatusNotifierItem/AppIndicator regression
// that can leave tray-based apps invisible and effectively uncloseable.
function hasKnownBrokenLinuxTrayRuntime() {
  if (process.platform !== 'linux') return false;
  const major = Number.parseInt(String(process.versions.electron || '').split('.')[0], 10);
  return major === 43;
}

// Repaints a window after it returns from the tray or system suspension. On
// Wayland, a long-hidden Chromium surface can otherwise remain blank even
// though the renderer and the local Gharmonize server are still healthy.
function repaintMainWindow(win) {
  if (!win || win.isDestroyed()) return;

  for (const delay of [0, 80, 260]) {
    setTimeout(() => {
      if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
      try { win.webContents.invalidate(); } catch {}
    }, delay);
  }
}

// Shows main window in the Electron runtime bridge.
function showMainWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (unresponsiveWindows.has(win)) {
    replaceMainWindow(win, 'a show request for an unresponsive renderer', { forceShow: true });
    return;
  }

  const showRequest = ++windowShowRequestSerial;
  try { if (win.isMinimized()) win.restore?.(); } catch {}
  try { win.show(); } catch {}
  try { if (win.isMinimized()) win.restore?.(); } catch {}
  try { win.focus(); } catch {}
  repaintMainWindow(win);
  try { win.setAlwaysOnTop(true); } catch {}
  setTimeout(() => {
    if (showRequest !== windowShowRequestSerial || win.isDestroyed()) return;
    try { win.setAlwaysOnTop(false); } catch {}
    if (win.isVisible() && !win.isMinimized()) {
      try { win.focus(); } catch {}
      repaintMainWindow(win);
    }
  }, 120);
  setTimeout(() => {
    if (showRequest !== windowShowRequestSerial || win.isDestroyed()) return;
    if (!win.isVisible() || win.isMinimized()) {
      try { win.restore?.(); } catch {}
      try { win.show(); } catch {}
    }
    if (win.isVisible() && !win.isMinimized() && !win.isFocused()) {
      try { win.moveTop?.(); } catch {}
      try { win.focus(); } catch {}
    }
  }, 350);
}

// Creates the renderer only when the user actually asks to see it. Autostart
// can therefore keep the backend and tray available without leaving a hidden
// Chromium page running for hours.
async function openMainWindow(reason = 'a user request') {
  try {
    const win = await createWindowOnce({ forceShow: true });
    rendererCreationDeferred = false;
    showMainWindow(win);
    flushPendingTrackExtractorFiles();
    console.log(`[window] open requested after ${reason}`);
    return win;
  } catch (error) {
    console.error('[window] open failed:', error?.stack || error?.message || error);
    return null;
  }
}

// Returns prefs path used for the Electron runtime bridge.
function getPrefsPath() {
  return path.join(app.getPath('userData'), 'preferences.json');
}

// Loads prefs for the Electron runtime bridge.
async function loadPrefs() {
  try {
    const p = getPrefsPath();
    if (!fs.existsSync(p)) return {};
    return JSON.parse(await fs.promises.readFile(p, 'utf8'));
  } catch (e) {
    console.warn('Could not load prefs:', e.message);
    return {};
  }
}

// Persists prefs for the Electron runtime bridge.
async function savePrefs(prefs) {
  try {
    await fs.promises.writeFile(getPrefsPath(), JSON.stringify(prefs, null, 2));
  } catch (e) {
    console.warn('Could not save prefs:', e.message);
  }
}

// Loads language dict for the Electron runtime bridge.
async function loadLanguageDict(lang) {
  try {
    let filePath;
    if (app.isPackaged) {
      filePath = path.join(process.resourcesPath, 'app.asar', 'public', 'lang', `${lang}.json`);
    } else {
      filePath = path.join(process.cwd(), 'public', 'lang', `${lang}.json`);
    }

    if (!fs.existsSync(filePath)) {
      if (lang !== 'en') return await loadLanguageDict('en');
      throw new Error('English fallback also failed');
    }

    const data = await fs.promises.readFile(filePath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    console.warn(`Could not load language file for ${lang}:`, error.message);
    if (lang !== 'en') {
      try { return await loadLanguageDict('en'); } catch {}
    }
    return {};
  }
}

let currentLanguage = 'en';
let currentDict = {};

// Initializes language for the Electron runtime bridge.
async function initializeLanguage() {
  try {
    const prefs = await loadPrefs();
    if (prefs.language) {
      currentLanguage = prefs.language;
    } else {
      const systemLanguage = app.getLocale() || 'en';
      const supportedLangs = ['en', 'tr', 'de', 'fr'];
      currentLanguage = supportedLangs.includes(systemLanguage) ? systemLanguage : 'en';
    }
    currentDict = await loadLanguageDict(currentLanguage);
  } catch (e) {
    console.warn('Language init failed:', e.message);
    currentDict = await loadLanguageDict('en');
  }
}

// Handles t in the Electron runtime bridge.
function t(key, fallback = key) {
  const value = currentDict[key];
  if (value === undefined) return fallback;
  return value;
}

function decodeFileArg(rawArg) {
  const value = String(rawArg || '').trim();
  if (!value) return '';
  if (/^file:\/\//i.test(value)) {
    try {
      return fileURLToPath(value);
    } catch {
      return value;
    }
  }
  return value;
}

function isTrackExtractorVideoFile(rawArg) {
  const filePath = decodeFileArg(rawArg);
  if (!filePath || filePath.startsWith('--')) return false;
  const ext = path.extname(filePath).toLowerCase();
  if (!TRACK_EXTRACTOR_VIDEO_EXTS.has(ext)) return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseTrackExtractorLaunchArgs(argv = []) {
  const files = [];
  const args = Array.isArray(argv) ? argv : [];

  for (let i = 1; i < args.length; i += 1) {
    const arg = String(args[i] || '');
    if (arg === '--extract-tracks') {
      const next = args[i + 1];
      if (next && isTrackExtractorVideoFile(next)) files.push(path.resolve(decodeFileArg(next)));
      i += 1;
      continue;
    }

    if (arg.startsWith('--extract-tracks=')) {
      const value = arg.slice('--extract-tracks='.length);
      if (isTrackExtractorVideoFile(value)) files.push(path.resolve(decodeFileArg(value)));
      continue;
    }

    if (isTrackExtractorVideoFile(arg)) {
      files.push(path.resolve(decodeFileArg(arg)));
    }
  }

  return [...new Set(files)];
}

function queueTrackExtractorFiles(files = []) {
  const valid = files
    .map(decodeFileArg)
    .filter(isTrackExtractorVideoFile)
    .map((filePath) => path.resolve(filePath));
  if (!valid.length) return;
  pendingTrackExtractorFiles = [...new Set([...pendingTrackExtractorFiles, ...valid])];
}

function flushPendingTrackExtractorFiles() {
  if (!rendererTrackExtractorReady || !mainWindowRef || mainWindowRef.isDestroyed()) return;
  if (!pendingTrackExtractorFiles.length) return;

  const files = pendingTrackExtractorFiles;
  pendingTrackExtractorFiles = [];
  mainWindowRef.webContents.send('open-track-extractor', { files });
}

function shellCommandQuote(value) {
  const raw = String(value || '').replace(/[\u0000\r\n]/g, '');
  const escaped = raw
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/g, '$1$1');
  return `"${escaped}"`;
}

function desktopExecQuote(value) {
  return `"${String(value || '').replace(/(["\\$`])/g, '\\$1')}"`;
}

function isEnabledEnvValue(value, defaultValue = true) {
  if (value === undefined || value === null || String(value).trim() === '') return defaultValue;
  return !['0', 'false', 'no', 'off', 'disabled'].includes(String(value).trim().toLowerCase());
}

function isTrackExtractorShellIntegrationEnabled() {
  return isEnabledEnvValue(process.env[TRACK_EXTRACTOR_SHELL_INTEGRATION_ENV], true);
}

function getWindowsTrackExtractorContextMenuKey(association) {
  return `HKCU\\Software\\Classes\\SystemFileAssociations\\${association}\\shell\\GharmonizeExtractTracks`;
}

async function applyWindowsTrackExtractorContextMenu() {
  if (process.platform !== 'win32' || !app.isPackaged) return;

  const label = t('trackExtractor.contextMenu', 'Extract tracks with Gharmonize');
  const command = `${shellCommandQuote(process.execPath)} --extract-tracks "%1"`;
  const icon = `${shellCommandQuote(process.execPath)},0`;

  for (const association of TRACK_EXTRACTOR_CONTEXT_MENU_ASSOCIATIONS) {
    const key = getWindowsTrackExtractorContextMenuKey(association);
    const commandKey = `${key}\\command`;
    try {
      await execFileAsync('reg', ['add', key, '/ve', '/d', label, '/f'], { windowsHide: true });
      await execFileAsync('reg', ['add', key, '/v', 'Icon', '/d', icon, '/f'], { windowsHide: true });
      await execFileAsync('reg', ['add', commandKey, '/ve', '/d', command, '/f'], { windowsHide: true });
    } catch (error) {
      console.warn('[track-extractor] Windows context menu registration failed:', error?.message || error);
      return;
    }
  }
}

async function removeWindowsTrackExtractorContextMenu() {
  if (process.platform !== 'win32' || !app.isPackaged) return;

  for (const association of TRACK_EXTRACTOR_CONTEXT_MENU_ASSOCIATIONS) {
    const key = getWindowsTrackExtractorContextMenuKey(association);
    await execFileAsync('reg', ['delete', key, '/f'], { windowsHide: true }).catch(() => {});
  }
}

function buildLinuxTrackExtractorDesktopFile() {
  const execPath = process.env.APPIMAGE || process.execPath;
  const mimeTypes = [
    'video/x-matroska',
    'video/webm',
    'video/mp4',
    'video/quicktime',
    'video/x-msvideo',
    'video/mp2t',
    'video/mpeg',
    'video/x-ms-wmv'
  ].join(';');

  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Gharmonize Track Extractor',
    `Comment=${t('trackExtractor.desktopComment', 'Extract individual tracks from video files')}`,
    `Exec=${desktopExecQuote(execPath)} --extract-tracks %f`,
    'Icon=gharmonize',
    'Terminal=false',
    'Categories=AudioVideo;Utility;',
    `MimeType=${mimeTypes};`,
    'StartupNotify=true',
    `StartupWMClass=${LINUX_DESKTOP_ID}`
  ].join('\n');
}

function getLinuxTrackExtractorDesktopPath() {
  return path.join(app.getPath('home'), '.local', 'share', 'applications', 'gharmonize-track-extractor.desktop');
}

async function updateLinuxDesktopDatabase(dir) {
  await execFileAsync('update-desktop-database', [dir], { windowsHide: true }).catch(() => {});
}

async function applyLinuxTrackExtractorOpenWith() {
  if (process.platform !== 'linux' || !app.isPackaged) return;

  try {
    const desktopPath = getLinuxTrackExtractorDesktopPath();
    const dir = path.dirname(desktopPath);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(desktopPath, `${buildLinuxTrackExtractorDesktopFile()}\n`, 'utf8');
    await fs.promises.chmod(desktopPath, 0o644).catch(() => {});
    await updateLinuxDesktopDatabase(dir);
  } catch (error) {
    console.warn('[track-extractor] Linux open-with registration failed:', error?.message || error);
  }
}

async function removeLinuxTrackExtractorOpenWith() {
  if (process.platform !== 'linux' || !app.isPackaged) return;

  try {
    const desktopPath = getLinuxTrackExtractorDesktopPath();
    const dir = path.dirname(desktopPath);
    if (fs.existsSync(desktopPath)) {
      await fs.promises.unlink(desktopPath);
    }
    await updateLinuxDesktopDatabase(dir);
  } catch (error) {
    console.warn('[track-extractor] Linux open-with removal failed:', error?.message || error);
  }
}

async function applyTrackExtractorShellIntegration() {
  try {
    if (isTrackExtractorShellIntegrationEnabled()) {
      await applyWindowsTrackExtractorContextMenu();
      await applyLinuxTrackExtractorOpenWith();
      return;
    }

    await removeWindowsTrackExtractorContextMenu();
    await removeLinuxTrackExtractorOpenWith();
  } catch (error) {
    console.warn('[track-extractor] Shell integration failed:', error?.message || error);
  }
}

process.on('gharmonize:settings-updated', (payload = {}) => {
  const updates = payload?.updates || {};
  if (!Object.prototype.hasOwnProperty.call(updates, TRACK_EXTRACTOR_SHELL_INTEGRATION_ENV)) return;
  applyTrackExtractorShellIntegration().catch((error) => {
    console.warn('[track-extractor] shell integration update failed:', error?.message || error);
  });
});

// Returns linux autostart desktop path used for the Electron runtime bridge.
function getLinuxAutostartDesktopPath() {
  return path.join(app.getPath('home'), '.config', 'autostart', 'Gharmonize.desktop');
}

// Builds linux desktop file for the Electron runtime bridge.
function buildLinuxDesktopFile(prefs = {}) {
  const appImage = process.env.APPIMAGE;
  const execPath = appImage || process.execPath;
  const execQuoted = execPath.includes(' ') ? `"${execPath}"` : execPath;
  const args = [];
  if (prefs.autoStart) args.push('--autostart');
  if (prefs.autoStart && prefs.startMinimized) args.push('--hidden');

  const tryExecLine = appImage
    ? `TryExec=${execPath}`
    : `TryExec=${process.execPath}`;

  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.2.0',
    'Name=Gharmonize',
    'GenericName=Media Toolkit',
    'Comment=Gharmonize',
    'Icon=gharmonize',
    tryExecLine,
    `Exec=env GHARMONIZE_AUTOSTART=1 ${execQuoted}${args.length ? ' ' + args.join(' ') : ''}`,
    'Terminal=false',
    'Categories=AudioVideo;Utility;',
    'StartupNotify=true',
    `StartupWMClass=${LINUX_DESKTOP_ID}`,
    'X-GNOME-Autostart-enabled=true',
    'X-GNOME-Autostart-Delay=3',
    'X-KDE-autostart-after=panel'
  ].join('\n');
}

// Handles apply linux autostart in the Electron runtime bridge.
async function applyLinuxAutostart(enabled) {
  const desktopPath = getLinuxAutostartDesktopPath();
  const dir = path.dirname(desktopPath);
  await fs.promises.mkdir(dir, { recursive: true });

  if (enabled) {
    const prefs = await loadPrefs();
    await fs.promises.writeFile(desktopPath, buildLinuxDesktopFile(prefs), 'utf8');
  } else {
    if (fs.existsSync(desktopPath)) await fs.promises.unlink(desktopPath);
  }
}

// Handles apply auto start from prefs in the Electron runtime bridge.
async function applyAutoStartFromPrefs() {
  const prefs = await loadPrefs();
  if (prefs.autoStart === undefined) return;

  if (process.platform === 'win32' || process.platform === 'darwin') {
    const open = !!prefs.autoStart;
    const args = [];
    if (open) args.push('--autostart');
    if (open && prefs.startMinimized) args.push('--hidden');

    app.setLoginItemSettings({
      openAtLogin: open,
      path: process.execPath,
      args
    });
  } else {
    try {
      await applyLinuxAutostart(!!prefs.autoStart);
    } catch (e) {
      console.warn('Linux autostart apply failed:', e.message);
    }
  }
}

// Handles sync keep alive flag from prefs in the Electron runtime bridge.
async function syncKeepAliveFlagFromPrefs() {
  const prefs = await loadPrefs();
  keepAliveInTray = !!prefs.alwaysMinimizeToTray;
}

// Updates auto start enabled used for the Electron runtime bridge.
async function setAutoStartEnabled(enabled) {
  const prefs = await loadPrefs();
  prefs.autoStart = !!enabled;

  if (!prefs.autoStart) prefs.startMinimized = false;

  prefs.updated = new Date().toISOString();
  await savePrefs(prefs);

  if (process.platform === 'win32' || process.platform === 'darwin') {
    const open = !!enabled;
    const args = [];
    if (open) args.push('--autostart');
    if (open && prefs.startMinimized) args.push('--hidden');

    app.setLoginItemSettings({
      openAtLogin: open,
      path: process.execPath,
      args
    });
  } else {
    try {
      await applyLinuxAutostart(!!enabled);
    } catch (e) {
      console.warn('Linux autostart setup failed:', e.message);
    }
  }
}

// Checks whether launched by auto start is valid for the Electron runtime bridge.
function isLaunchedByAutoStart() {
  if (process.platform === 'win32') {
    if (process.argv.includes('--autostart') || process.argv.includes('--hidden')) return true;
    try { return !!app.getLoginItemSettings().wasOpenedAtLogin; } catch { return false; }
  }
  return process.env.GHARMONIZE_AUTOSTART === '1';
}

// Handles refresh tray menu in the Electron runtime bridge.
async function refreshTrayMenu() {
  if (!tray) return;

  const prefs = await loadPrefs();
  const iconMode = normalizeTrayIconMode(prefs.trayIconMode);
  trayIconManager?.setMode(iconMode);

  trayMenu = Menu.buildFromTemplate([
    {
      label: t('tray.show', 'Show'),
      click: () => void openMainWindow('the tray menu')
    },
    {
      label: t('tray.icon', 'Tray icon'),
      submenu: TRAY_ICON_MODES.map(mode => ({
        label: t(`tray.icon.${mode}`, { original: 'Original', dark: 'Dark', light: 'Light', auto: 'Automatic' }[mode]),
        type: 'radio',
        checked: iconMode === mode,
        click: async () => {
          const p = await loadPrefs();
          p.trayIconMode = mode;
          p.updated = new Date().toISOString();
          await savePrefs(p);
          await refreshTrayMenu();
        }
      }))
    },
    {
      label: t('tray.autostart', 'Start on login'),
      type: 'checkbox',
      checked: !!prefs.autoStart,
      click: async (menuItem) => {
        await setAutoStartEnabled(menuItem.checked);
        await refreshTrayMenu();
      }
    },
    {
      label: t('tray.startMinimized', 'Start minimized (tray)'),
      type: 'checkbox',
      enabled: !!prefs.autoStart,
      checked: !!prefs.startMinimized,
      click: async (menuItem) => {
        const p = await loadPrefs();
        p.startMinimized = !!menuItem.checked;
        p.updated = new Date().toISOString();
        await savePrefs(p);
        await refreshTrayMenu();
      }
    },
    {
      label: t('tray.alwaysToTray', 'Always minimize to tray'),
      type: 'checkbox',
      checked: !!prefs.alwaysMinimizeToTray,
      click: async (menuItem) => {
        const p = await loadPrefs();
        p.alwaysMinimizeToTray = !!menuItem.checked;
        p.updated = new Date().toISOString();
        await savePrefs(p);

        keepAliveInTray = !!p.alwaysMinimizeToTray;

        await refreshTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: t('tray.quit', 'Quit'),
      click: async () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(null);
  tray.setContextMenu(trayMenu);
  tray.setToolTip(t('tray.tooltip', 'Gharmonize'));
}

// Handles ensure tray in the Electron runtime bridge.
async function ensureTray(win) {
  if (win && !win.isDestroyed()) mainWindowRef = win;
  if (tray) return tray;
  if (creatingTrayPromise) return creatingTrayPromise;

  creatingTrayPromise = createTray();
  try {
    return await creatingTrayPromise;
  } finally {
    creatingTrayPromise = null;
  }
}

async function createTray() {
  if (hasKnownBrokenLinuxTrayRuntime()) {
    console.warn(`[tray] disabled on Electron ${process.versions.electron} for Linux because of the upstream StatusNotifierItem regression`);
    return null;
  }

  const iconPath = resolveTrayIcon();
  try {
    trayIconManager?.dispose();
    trayIconManager = createTrayIconManager({
      nativeImage, nativeTheme, platform: process.platform,
      assetDir: fileURLToPath(new URL('./assets/', import.meta.url)),
      originalIconPath: iconPath
    });
    const prefs = await loadPrefs();
    trayIconManager.setMode(prefs.trayIconMode);
    tray = new Tray(trayIconManager.getImage());
    trayIconManager.attach(tray);
    tray.setToolTip('Gharmonize');

    await refreshTrayMenu();

    const toggleFromTray = (reason) => {
      const now = Date.now();
      // Some trays emit click twice plus double-click for one gesture. Toggle
      // only once so a restore cannot immediately hide the same window again.
      if (now - lastTrayToggleAt < 550) {
        return;
      }
      lastTrayToggleAt = now;
      if (mainWindowRef && !mainWindowRef.isDestroyed() && mainWindowRef.isVisible() && !mainWindowRef.isMinimized()) {
        hideMainWindowToTray(mainWindowRef);
      } else {
        void openMainWindow(reason);
      }
    };
    tray.on('click', () => toggleFromTray('a tray click'));
    tray.on('double-click', () => toggleFromTray('a tray double-click'));
    tray.on('right-click', () => tray?.popUpContextMenu());
    tray.on('mouse-up', (event) => {
      if (event.button === 2) tray?.popUpContextMenu();
    });

    console.log('[tray] ready:', iconPath);
    return tray;
  } catch (error) {
    trayIconManager?.dispose();
    trayIconManager = null;
    try { tray?.destroy(); } catch {}
    tray = null;
    trayMenu = null;
    console.error('[tray] creation failed:', error?.stack || error?.message || error);
    return null;
  }
}

// Resolves icon for the Electron runtime bridge.
function resolveIcon() {
  if (process.platform === 'win32') {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'build', 'icon.ico')
      : path.join(process.cwd(), 'build', 'icon.ico');
  }
  if (process.platform === 'linux') {
    // The app logo (public/src/logo.png as build/icons); the tray keeps its own.
    return app.isPackaged
      ? path.join(process.resourcesPath, 'icons', '512x512.png')
      : path.join(process.cwd(), 'build', 'icons', '512x512.png');
  }
  return undefined;
}

// AppImage only: icon + desktop entry so docks and search show the logo.
async function applyLinuxAppImageIntegration() {
  if (process.platform !== 'linux' || !app.isPackaged || !process.env.APPIMAGE) return;
  try {
    const result = integrateAppImage({
      appImage: process.env.APPIMAGE,
      iconsDir: path.join(process.resourcesPath, 'icons'),
      home: app.getPath('home')
    });
    if (result.desktop === 'written' || result.desktop === 'removed') {
      await updateLinuxDesktopDatabase(path.join(process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share'), 'applications'));
    }
    if (result.icons || result.desktop === 'written' || result.desktop === 'removed') {
      console.log(`[desktop] AppImage integration: ${result.icons} icon(s), desktop entry ${result.desktop}`);
    }
  } catch (error) {
    console.warn('[desktop] AppImage integration failed:', error?.message || error);
  }
}

// Checks whether port ready is valid for the Electron runtime bridge.
function isPortReady(port, host = HOST, timeout = 400) {
  return new Promise((resolve) => {
    const s = new net.Socket()
    // Handles done in the Electron runtime bridge.
    const done = ok => { try { s.destroy() } catch {} ; resolve(ok) }
    s.setTimeout(timeout)
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
    s.connect(port, host)
  })
}

// Handles wait for server in the Electron runtime bridge.
async function waitForServer(port, retries = 75, delayMs = 200) {
  for (let i = 0; i < retries; i++) {
    if (await isPortReady(port)) return;
    await new Promise(r => setTimeout(r, delayMs))
  }
  throw new Error(`Server not reachable on ${HOST}:${port}`)
}

// Checks whether the desktop bridge can bind the requested local port.
function canBindPort(port, host = HOST) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    const done = (ok) => {
      probe.removeAllListeners();
      try { probe.close(() => resolve(ok)); } catch { resolve(ok); }
    };

    probe.once('error', () => done(false));
    probe.once('listening', () => done(true));
    probe.listen(Number(port), host);
  });
}

// Picks a local port for the packaged desktop server without attaching to an existing process.
async function resolveDesktopServerPort() {
  const requested = Number(PORT || 5174);
  if (!Number.isFinite(requested) || requested <= 0) return '5174';

  if (await canBindPort(requested)) {
    return String(requested);
  }

  if (process.env.PORT) {
    throw new Error(`Port ${requested} is already in use`);
  }

  for (let candidate = requested + 1; candidate < requested + 100; candidate += 1) {
    if (await canBindPort(candidate)) {
      console.warn(`[desktop] Port ${requested} is busy; using ${candidate}.`);
      return String(candidate);
    }
  }

  throw new Error(`No available local port found near ${requested}`);
}

// Handles check desktop binaries in the Electron runtime bridge.
function checkDesktopBinaries() {
  const missing = [];
  const tools = [
    { name: 'ffmpeg', bin: FFMPEG_BIN },
    { name: 'ffprobe', bin: FFPROBE_BIN },
    { name: 'mkvmerge', bin: MKVMERGE_BIN },
    { name: 'yt-dlp', bin: YTDLP_BIN },
    { name: 'deno', bin: DENO_BIN }
  ];

  for (const tool of tools) {
    const exists = fs.existsSync(tool.bin);
    if (!exists) missing.push(tool);
  }

  if (missing.length > 0) {
    const list = missing.map(t => `${t.name}: ${t.bin}`).join('\n');
    console.warn(`[binaries] missing bundled binaries, continuing with PATH/web cache fallback:\n${list}`);
  }
}

// Handles attach downloads in the Electron runtime bridge.
function attachDownloads(win) {
  const ses = win.webContents.session || session.defaultSession;
  ses.removeAllListeners('will-download');

  ses.on('will-download', (event, item) => {
    item.once('done', async (_ev, state) => {
      if (state !== 'completed') return;
    });
  });
}

// Returns nav state used for the Electron runtime bridge.
function getNavState(webContents) {
  const nav = webContents.navigationHistory;
  if (nav && typeof nav.canGoBack === 'function' && typeof nav.canGoForward === 'function') {
    return { canGoBack: nav.canGoBack(), canGoForward: nav.canGoForward() };
  }
  return { canGoBack: webContents.canGoBack(), canGoForward: webContents.canGoForward() };
}

// Resolves safest existing output root for open-folder actions.
function resolveOutputOpenRootDir() {
  return resolveOutputsLocation().outputDir;
}

// Resolves output subdir safely against root.
function resolveOutputOpenDir(rawSubdir = '', outputRootDir = resolveOutputOpenRootDir()) {
  const root = path.resolve(outputRootDir || resolveOutputOpenRootDir());
  const src = String(rawSubdir || '').trim().replace(/^[/\\]+|[/\\]+$/g, '');
  if (!src) return root;

  const parts = src.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return root;
  if (parts.some((p) => p === '.' || p === '..')) return null;

  const rel = parts.join(path.sep);
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

// Builds and show context menu for the Electron runtime bridge.
function buildAndShowContextMenu(win, params) {
  const wc = win.webContents;
  const { canGoBack, canGoForward } = getNavState(wc);

  const isEditable = params.isEditable;
  const hasSelection = params.selectionText && params.selectionText.trim().length > 0;
  const hasLink = params.linkURL && params.linkURL.length > 0;
  const isImage = params.mediaType === 'image' && params.srcURL;

  const template = [];

  template.push(
    { label: t('contextMenu.back', 'Back'), role: 'back', enabled: canGoBack },
    { label: t('contextMenu.forward', 'Forward'), role: 'forward', enabled: canGoForward },
    { type: 'separator' },
    {
      label: t('contextMenu.reload', 'Reload'),
      click: () => replaceMainWindow(win, 'a manual reload')
    },
    { type: 'separator' }
  );

  if (isEditable) {
    template.push(
      { label: t('contextMenu.undo', 'Undo'), role: 'undo' },
      { label: t('contextMenu.redo', 'Redo'), role: 'redo' },
      { type: 'separator' },
      { label: t('contextMenu.cut', 'Cut'), role: 'cut' },
      { label: t('contextMenu.copy', 'Copy'), role: 'copy' },
      { label: t('contextMenu.paste', 'Paste'), role: 'paste' },
      { label: t('contextMenu.pasteAndMatchStyle', 'Paste and Match Style'), role: 'pasteAndMatchStyle' },
      { label: t('contextMenu.selectAll', 'Select All'), role: 'selectAll' },
      { type: 'separator' }
    );
  } else if (hasSelection) {
    template.push({ label: t('contextMenu.copy', 'Copy'), role: 'copy' }, { type: 'separator' });
  }

  if (hasLink) {
    template.push({
      label: t('contextMenu.openLinkInBrowser', 'Open link in browser'),
      click: () => safeOpenExternal(params.linkURL).catch(() => {})
    });
    template.push({ type: 'separator' });
  }

  if (isImage) {
    template.push(
      { label: t('contextMenu.saveImageAs', 'Save image as...'), click: () => wc.downloadURL(params.srcURL) },
      { label: t('contextMenu.copyImage', 'Copy image'), click: () => wc.copyImageAt(params.x, params.y) },
      { label: t('contextMenu.copyImageAddress', 'Copy image address'), click: () => clipboard.writeText(params.srcURL) }
    );
    template.push({ type: 'separator' });
  }

  if (!app.isPackaged || process.env.NODE_ENV === 'development') {
    template.push({ label: t('contextMenu.inspect', 'Inspect'), click: () => wc.inspectElement(params.x, params.y) });
  }

  const menu = Menu.buildFromTemplate(template);
  menu.popup({ window: win });
}

// Creates app menu for the Electron runtime bridge.
function createAppMenu(win) {
  const template = [];
  const projectUrl = 'https://github.com/G-grbz/Gharmonize';
  const licenseUrl = 'https://github.com/G-grbz/Gharmonize/blob/main/LICENSE.md';

  template.push({
    label: 'Help',
    submenu: [
      {
        label: 'About Gharmonize',
        click: () => {
          dialog.showMessageBox(win, {
            type: 'info',
            title: 'About Gharmonize',
            message: 'Gharmonize',
            detail: [
              'Gharmonize is licensed under the GNU General Public License v3.0 (GPL-3.0-only).',
              '',
              'This application bundles the following third-party command-line tools:',
              '- FFmpeg / FFprobe',
              '- MKVToolNix tools',
              '- yt-dlp',
              '- deno',
              '',
              'License details:',
              licenseUrl,
              '',
              'Source code:',
              projectUrl
            ].join('\n')
          });
        }
      },
      { type: 'separator' },
      { label: 'Open License Details', click: () => safeOpenExternal(licenseUrl).catch(() => {}) },
      { label: 'Open GitHub (Project Page)', click: () => safeOpenExternal(projectUrl).catch(() => {}) }
    ]
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Determines whether start hidden should run for the Electron runtime bridge.
async function shouldStartHidden() {
  const prefs = await loadPrefs();
  if (process.argv.includes('--hidden')) return true;
  const auto = isLaunchedByAutoStart();
  if (auto && prefs.startMinimized) return true;

  return false;
}

function isTrustedRendererUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ''));
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(url.hostname) && String(url.port || '80') === String(PORT);
  } catch {
    return false;
  }
}

function assertTrustedIpcSender(event) {
  const sourceUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!isTrustedRendererUrl(sourceUrl)) throw new Error('Untrusted IPC sender');
}

async function safeOpenExternal(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!isSafeExternalUrl(value)) throw new Error('Blocked unsafe external URL');
  await shell.openExternal(value);
}

// Creates window for the Electron runtime bridge.
function createWindow({ forceShow = false, restoreBounds = null, wasMaximized = false } = {}) {
  rendererTrackExtractorReady = false;
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    title: 'Gharmonize',
    icon: resolveIcon(),
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      enableRemoteModule: false,
      sandbox: true,
      preload: path.join(path.dirname(fileURLToPath(import.meta.url)), 'preload.cjs')
    },
    show: false
  });

  let unresponsiveRecoveryTimer = null;
  let initialVisibilitySettled = false;

  const settleInitialVisibility = async (trigger) => {
    if (initialVisibilitySettled || win.isDestroyed()) return;
    initialVisibilitySettled = true;

    try {
      const trayInstance = await ensureTray(win);
      if (win.isDestroyed()) return;

      if (restoreBounds) {
        try { win.setBounds(restoreBounds); } catch {}
      }
      if (wasMaximized) {
        try { win.maximize(); } catch {}
      }

      const startHidden = !forceShow && await shouldStartHidden();
      if (startHidden && trayInstance) {
        parkMainWindow(win, 'hidden startup');
        return;
      }
      if (startHidden && !trayInstance) {
        console.warn('[tray] start-minimized requested, but tray is unavailable; showing the main window instead');
      }

      win.show();
      win.focus();
      win.setMenuBarVisibility(true);
      repaintMainWindow(win);
      console.log(`[window] shown after ${trigger}`);
    } catch (error) {
      initialVisibilitySettled = false;
      console.error('[window] initial visibility failed:', error?.stack || error?.message || error);
    }
  };

  win.on('show', () => {
    if (unresponsiveWindows.has(win)) {
      replaceMainWindow(win, 'an unresponsive window becoming visible', { forceShow: true });
      return;
    }
    repaintMainWindow(win);
  });
  win.on('restore', () => repaintMainWindow(win));

  win.on('unresponsive', () => {
    console.error('[window] renderer became unresponsive');
    unresponsiveWindows.add(win);
    clearTimeout(unresponsiveRecoveryTimer);
    unresponsiveRecoveryTimer = setTimeout(() => {
      if (win.isDestroyed()) return;
      if (win.isVisible() && !win.isMinimized()) {
        replaceMainWindow(win, 'an unresponsive visible renderer', { forceShow: true });
      } else {
        console.warn('[window] background renderer remains unresponsive; replacement deferred until it is shown');
      }
    }, 5000);
  });

  win.on('responsive', () => {
    unresponsiveWindows.delete(win);
    clearTimeout(unresponsiveRecoveryTimer);
    unresponsiveRecoveryTimer = null;
    if (win.isVisible() && !win.isMinimized()) repaintMainWindow(win);
  });

  win.on('closed', () => {
    unresponsiveWindows.delete(win);
    clearTimeout(unresponsiveRecoveryTimer);
    unresponsiveRecoveryTimer = null;
    if (mainWindowRef === win) mainWindowRef = null;
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[window] renderer process gone:', details?.reason || 'unknown');
    if (details?.reason === 'clean-exit') return;
    if (!win.isVisible() || win.isMinimized()) {
      unresponsiveWindows.add(win);
      return;
    }
    replaceMainWindow(win, `renderer exit (${details?.reason || 'unknown'})`);
  });

  win.webContents.on('did-finish-load', () => {
    repaintMainWindow(win);
  });
  win.webContents.once('did-finish-load', () => {
    setTimeout(() => void settleInitialVisibility('page load'), 100);
  });

  win.webContents.on('context-menu', (event, params) => {
    event.preventDefault();
    buildAndShowContextMenu(win, params);
  });

  win.on('close', async (e) => {
    if (isQuitting || isHidingToTray || windowsBeingReplaced.has(win)) return;

    e.preventDefault();

    try {
      const prefs = await loadPrefs();

      if (prefs.alwaysMinimizeToTray) {
        const trayInstance = await ensureTray(win);
        if (trayInstance) {
          isHidingToTray = true;
          hideMainWindowToTray(win);
          isHidingToTray = false;
          return;
        }
        console.warn('[tray] unavailable; closing Gharmonize instead of leaving a hidden background process');
      }
      isQuitting = true;
      app.quit();
    } catch (err) {
      console.error('Close handler crashed:', err);
      isQuitting = true;
      app.quit();
    }
  });

  win.once('ready-to-show', () => void settleInitialVisibility('ready-to-show'));
  setTimeout(() => void settleInitialVisibility('startup fallback'), 5000);

  attachDownloads(win);
  createAppMenu(win);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) void safeOpenExternal(url).catch((error) => console.warn('External URL blocked:', error.message));
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (isTrustedRendererUrl(url)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) void safeOpenExternal(url).catch(() => {});
  });



  win.loadURL(`http://${HOST}:${PORT}`).catch(console.error);

  return win;
}

ipcMain.handle('update-language', async (_event, lang) => {
  assertTrustedIpcSender(_event);
  try {
    if (!['en', 'tr', 'de', 'fr'].includes(lang)) {
      throw new Error(`Unsupported language: ${lang}`);
    }

    const prefs = await loadPrefs();
    prefs.language = lang;
    prefs.updated = new Date().toISOString();
    await savePrefs(prefs);

    currentLanguage = lang;
    currentDict = await loadLanguageDict(lang);

    await refreshTrayMenu();

    return { success: true, language: lang };
  } catch (e) {
    console.error('Language update failed:', e);
    return { success: false, error: e.message };
  }
});

ipcMain.handle('select-directory', async (_event, defaultPath = '') => {
  assertTrustedIpcSender(_event);
  try {
    const raw = String(defaultPath || '').trim();
    let suggestedPath;

    if (raw) {
      const resolved = path.resolve(raw);
      if (fs.existsSync(resolved)) {
        try {
          const stat = fs.statSync(resolved);
          suggestedPath = stat.isDirectory() ? resolved : path.dirname(resolved);
        } catch {
          suggestedPath = path.dirname(resolved);
        }
      } else {
        suggestedPath = path.dirname(resolved);
      }
    }

    const win =
      BrowserWindow.getFocusedWindow()
      || mainWindowRef
      || BrowserWindow.getAllWindows()[0];

    const result = await dialog.showOpenDialog(win || undefined, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: suggestedPath
    });

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { canceled: true };
    }

    return { canceled: false, path: result.filePaths[0] };
  } catch (e) {
    return { canceled: true, error: e?.message || 'Failed to select directory' };
  }
});

ipcMain.handle('select-video-file', async (_event, defaultPath = '') => {
  assertTrustedIpcSender(_event);
  try {
    const raw = String(defaultPath || '').trim();
    let suggestedPath;

    if (raw) {
      const resolved = path.resolve(raw);
      if (fs.existsSync(resolved)) {
        try {
          const stat = fs.statSync(resolved);
          suggestedPath = stat.isDirectory() ? resolved : path.dirname(resolved);
        } catch {
          suggestedPath = path.dirname(resolved);
        }
      } else {
        suggestedPath = path.dirname(resolved);
      }
    }

    const win =
      BrowserWindow.getFocusedWindow()
      || mainWindowRef
      || BrowserWindow.getAllWindows()[0];

    const result = await dialog.showOpenDialog(win || undefined, {
      properties: ['openFile'],
      defaultPath: suggestedPath,
      filters: [
        {
          name: 'Video files',
          extensions: Array.from(TRACK_EXTRACTOR_VIDEO_EXTS).map((ext) => ext.replace(/^\./, ''))
        },
        { name: 'All files', extensions: ['*'] }
      ]
    });

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { canceled: true };
    }

    return { canceled: false, path: result.filePaths[0] };
  } catch (e) {
    return { canceled: true, error: e?.message || 'Failed to select video file' };
  }
});

ipcMain.handle('open-output-folder', async (_event, subdir = '') => {
  assertTrustedIpcSender(_event);
  try {
    const rootDir = resolveOutputOpenRootDir();
    const targetDir = resolveOutputOpenDir(subdir, rootDir);
    if (!targetDir) {
      return { success: false, error: 'Invalid output folder path' };
    }

    await fs.promises.mkdir(targetDir, { recursive: true });
    const errMsg = await shell.openPath(targetDir);
    if (errMsg) {
      return { success: false, error: errMsg };
    }

    return { success: true, path: targetDir };
  } catch (e) {
    return { success: false, error: e?.message || 'Failed to open output folder' };
  }
});

// The folder for tools that are copied by hand on a computer without internet.
ipcMain.handle('open-tools-folder', async (_event) => {
  assertTrustedIpcSender(_event);
  try {
    const errMsg = await shell.openPath(getDynamicBinariesStatus().folder);
    return errMsg ? { success: false, error: errMsg } : { success: true };
  } catch (e) {
    return { success: false, error: e?.message || 'Failed to open the tools folder' };
  }
});

ipcMain.handle('get-current-language', async (_event) => {
  assertTrustedIpcSender(_event);
  return { language: currentLanguage };
});

ipcMain.handle('get-desktop-bridge-token', async (_event) => {
  assertTrustedIpcSender(_event);
  return { token: DESKTOP_BRIDGE_TOKEN };
});

ipcMain.handle('track-extractor-ready', async (_event) => {
  assertTrustedIpcSender(_event);
  rendererTrackExtractorReady = true;
  flushPendingTrackExtractorFiles();
  return { success: true, token: DESKTOP_BRIDGE_TOKEN };
});

const gotLock = app.requestSingleInstanceLock();
console.log('[boot] argv:', process.argv);
queueTrackExtractorFiles(parseTrackExtractorLaunchArgs(process.argv));

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', async (_event, _commandLine, _workingDirectory) => {
    try {
      const files = parseTrackExtractorLaunchArgs(_commandLine);
      if (files.length) queueTrackExtractorFiles(files);
      if (!app.isReady()) {
        showOnWindowReady = true;
        return;
      }
      await openMainWindow('a second application launch');
    } catch (e) {
      console.error('second-instance handler failed:', e);
    }
  });
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  await cleanupWindowsRunEntries();
  await initializeLanguage();
  await applyAutoStartFromPrefs();
  await syncKeepAliveFlagFromPrefs();
  initializeDynamicBinaries().catch((error) => {
    console.warn('[binaries] dynamic init failed, fallback active:', error?.message || error);
  });

  app.setAppUserModelId('com.gharmonize.app');

  powerMonitor.on('resume', () => {
    setTimeout(() => {
      if (!mainWindowRef || mainWindowRef.isDestroyed()) return;
      if (mainWindowRef.isVisible() && !mainWindowRef.isMinimized()) showMainWindow(mainWindowRef);
    }, 350);
  });

  powerMonitor.on('unlock-screen', () => {
    if (mainWindowRef && !mainWindowRef.isDestroyed() && mainWindowRef.isVisible() && !mainWindowRef.isMinimized()) {
      repaintMainWindow(mainWindowRef);
    }
  });

  try {
    if (app.isPackaged) checkDesktopBinaries();
    PORT = await startDesktopServer({
      isPackaged: app.isPackaged,
      externalServer: process.argv.includes('--external-server'),
      resourcesPath: process.resourcesPath,
      port: PORT,
      resolvePort: resolveDesktopServerPort,
      waitForServer
    });
    await applyTrackExtractorShellIntegration();
    await applyLinuxAppImageIntegration();
    const startHidden = await shouldStartHidden();
    const queuedShow = showOnWindowReady;
    if (queuedShow || !startHidden) {
      showOnWindowReady = false;
      await openMainWindow(queuedShow ? 'a queued launch request' : 'normal startup');
    } else {
      rendererCreationDeferred = true;
      const trayInstance = await ensureTray(null);
      if (trayInstance) {
        console.log('[window] renderer creation deferred until the hidden app is opened');
      } else {
        rendererCreationDeferred = false;
        await openMainWindow('tray initialization failure');
      }
    }
  } catch (error) {
    console.error('❌ Failed to start Gharmonize:', error);
    dialog.showErrorBox(
      'Startup Error',
      `Failed to start Gharmonize:\n\n${error.message}\n\nPlease check the bundled binaries folder (resources/bin).`
    );
    app.quit();
  }
});

app.on('activate', () => {
  if (!mainWindowRef || mainWindowRef.isDestroyed() || !mainWindowRef.isVisible() || mainWindowRef.isMinimized()) {
    void openMainWindow('application activation');
  }
});

app.on('window-all-closed', () => {
  if (windowRecoveryInProgress) return;
  if (rendererCreationDeferred && !isQuitting) return;
  if (keepAliveInTray && tray && !isQuitting) return;

  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  trayIconManager?.dispose();
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});
