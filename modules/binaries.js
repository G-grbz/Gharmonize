import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFileSafe } from "./safeProcess.js";
import { createBinaryTempManager } from "./binaryTemp.js";
import { resolveRuntimeCacheDir } from "./runtimeEnvironment.js";
import { archivedFfmpegCandidates, compatibilityFfmpegAssets, ffmpegSdkTier, nvencAvailableApi } from "./ffmpegCompatibility.js";
import { assertPathWithinAny } from "./security.js";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { areWebBinariesEnabled } from "./settingRules.js";
import { classifyToolError, createSpeedMeter, isRetryableDownloadError } from "./binaryProgress.js";
import {
  isSameYtDlpRelease,
  normalizeYtDlpVersion,
  isSameDenoRelease,
  normalizeDenoVersion
} from "./toolVersion.js";

const execFileAsync = promisify(execFileSafe);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isElectron = !!process.versions.electron;
const resourcesPath =
  isElectron && typeof process.resourcesPath === "string"
    ? process.resourcesPath
    : null;

const isPackagedElectron =
  !!resourcesPath && !resourcesPath.includes("node_modules");

const PACKAGED_BIN_DIR = resourcesPath
  ? path.join(resourcesPath, "bin")
  : null;
const DEV_BIN_DIR = path.resolve(__dirname, "..", "build", "bin");
export const IS_DOCKER = fs.existsSync("/.dockerenv");
// Read live: the switch in Settings applies to the next refresh or restart.
const webBinariesEnabled = () => areWebBinariesEnabled(process.env, { inDocker: IS_DOCKER });
const webForceDockerOverride = () => IS_DOCKER && process.env.GHARMONIZE_WEB_BINARIES_IN_DOCKER === "1";
const WEB_TIMEOUT_MS = Math.max(1000, Number(process.env.GHARMONIZE_WEB_TIMEOUT_MS || 5000));
const WEB_TTL_MS = Math.max(60_000, Number(process.env.GHARMONIZE_WEB_TTL_MS || (6 * 60 * 60 * 1000)));
// The first start of a freshly downloaded executable can be slow on Windows:
// antivirus scans it, and yt-dlp then unpacks its one-file bundle to disk.
const BINARY_VERIFY_TIMEOUT_MS = 60_000;
// Downloads: tries per file, and how long a connection may stay silent.
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_STALL_MS = 45_000;
const HTTP_HEADERS = {
  "User-Agent": "Gharmonize-Binaries"
};
const GH_HEADERS = {
  ...HTTP_HEADERS,
  "Accept": "application/vnd.github+json"
};

const YTDLP_ASSETS = {
  linux: {
    x64: "yt-dlp_linux",
    arm64: "yt-dlp_linux_aarch64"
  },
  win32: {
    x64: "yt-dlp.exe",
    arm64: "yt-dlp.exe"
  },
  darwin: {
    x64: "yt-dlp_macos",
    arm64: "yt-dlp_macos"
  }
};

const DENO_ASSETS = {
  linux: {
    x64: "deno-x86_64-unknown-linux-gnu.zip",
    arm64: "deno-aarch64-unknown-linux-gnu.zip"
  },
  win32: {
    x64: "deno-x86_64-pc-windows-msvc.zip",
    arm64: "deno-aarch64-pc-windows-msvc.zip"
  },
  darwin: {
    x64: "deno-x86_64-apple-darwin.zip",
    arm64: "deno-aarch64-apple-darwin.zip"
  }
};

const FFMPEG_RELEASE_TARGETS = {
  linux: {
    x64: { token: "linux64", extension: ".tar.xz" },
    arm64: { token: "linuxarm64", extension: ".tar.xz" }
  },
  win32: {
    x64: { token: "win64", extension: ".zip" },
    arm64: { token: "winarm64", extension: ".zip" }
  }
};

// Stable/release builds are the default. Read the channel dynamically so a
// value saved from Settings is honored by a manual binary refresh immediately.
function getFfmpegChannel() {
  return String(process.env.GHARMONIZE_FFMPEG_CHANNEL || "stable")
    .trim()
    .toLowerCase() === "master" ? "master" : "stable";
}

const WINDOWS_7Z_EXTRACTORS = [
  ["tar", ["-xf"]],
  ["7z", ["x", "-y"]],
  ["7zr", ["x", "-y"]],
  ["7za", ["x", "-y"]],
  ["bsdtar", ["-xf"]]
];

// Selects exe name for core application logic.
function pickExeName(baseName) {
  if (process.platform === "win32") {
    return `${baseName}.exe`;
  }
  return baseName;
}

// Finds executable in PATH for binary resolution.
function findOnPath(exeName) {
  const allPaths = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const p of allPaths) {
    const candidate = path.join(p, exeName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
    }
  }
  return null;
}

// FFprobe and mkvpropedit ship next to FFmpeg and mkvmerge. When only the main
// program has a configured path, its companion is taken from the same folder.
const COMPANION_OF = { FFPROBE_BIN: "FFMPEG_BIN", MKVPROPEDIT_BIN: "MKVMERGE_BIN" };
function findConfiguredCompanion(envVarName, baseName) {
  const main = String(process.env[COMPANION_OF[envVarName]] || "").trim();
  if (!main || !path.isAbsolute(main)) return null;
  const candidate = path.join(path.dirname(main), pickExeName(baseName));
  return isExecutable(candidate) ? candidate : null;
}

// Resolves bin for core application logic.
function resolveBin(envVarName, baseName) {
  const configured = String(process.env[envVarName] || "").trim();
  if (configured) {
    return configured;
  }

  const companion = findConfiguredCompanion(envVarName, baseName);
  if (companion) return companion;

  const exeName = pickExeName(baseName);
  if (PACKAGED_BIN_DIR) {
    const candidate = path.join(PACKAGED_BIN_DIR, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  if (fs.existsSync(path.join(DEV_BIN_DIR, exeName))) {
    return path.join(DEV_BIN_DIR, exeName);
  }

  const managedCachePath = resolveManagedCacheBin(baseName);
  if (managedCachePath) {
    return managedCachePath;
  }

  // A desktop installation must not silently depend on host FFmpeg. Missing
  // tools stay at their managed destination until startup downloads them.
  if (isPackagedElectron && ["ffmpeg", "ffprobe"].includes(baseName)) {
    return path.join(WEB_CACHE_DIR, exeName);
  }

  const fromPath = findOnPath(exeName);
  if (fromPath) {
    return fromPath;
  }

  return exeName;
}

// Returns web cache directory used for web-first binaries.
function resolveWebCacheDir() {
  const fromEnv = String(process.env.GHARMONIZE_WEB_CACHE_DIR || "").trim();
  const dataDir = String(process.env.DATA_DIR || "").trim();
  const homeDir = String(process.env.HOME || "").trim();
  const localAppData = String(process.env.LOCALAPPDATA || "").trim();

  const candidates = [
    fromEnv ? path.resolve(fromEnv) : null,
    dataDir ? path.join(resolveRuntimeCacheDir(), "binaries") : null,
    dataDir ? path.join(path.resolve(dataDir), "web-bin") : null,
    process.platform === "win32" && localAppData
      ? path.join(localAppData, "Gharmonize", "web-bin")
      : null,
    homeDir ? path.join(homeDir, ".cache", "gharmonize", "web-bin") : null
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(candidate, 0o700); } catch {}
      fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK);
      return candidate;
    } catch {
    }
  }

  const fallback = fs.mkdtempSync(path.join(os.tmpdir(), "gharmonize-web-bin-"));
  try { fs.chmodSync(fallback, 0o700); } catch {}
  return fallback;
}

const WEB_CACHE_DIR = resolveWebCacheDir();
const WEB_RUNTIME_TMP_DIR = path.join(WEB_CACHE_DIR, "tmp");
const WEB_META_FILE = path.join(WEB_CACHE_DIR, "metadata.json");

function resolveBinaryRuntimeTmpDir() {
  const configured = String(process.env.GHARMONIZE_BINARY_TMP_DIR || "").trim();
  const candidates = [
    configured ? path.resolve(configured) : null,
    WEB_RUNTIME_TMP_DIR,
    path.join(process.cwd(), "temp", "binary-tmp")
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(candidate, 0o700); } catch {}
      fs.accessSync(candidate, fs.constants.W_OK | fs.constants.X_OK);
      return candidate;
    } catch {
    }
  }

  const fallback = fs.mkdtempSync(path.join(os.tmpdir(), "gharmonize-bin-tmp-"));
  try { fs.chmodSync(fallback, 0o700); } catch {}
  return fallback;
}

let binaryTempManager;
export function getBinaryRuntimeEnv(extraEnv = {}) {
  binaryTempManager ||= createBinaryTempManager(resolveBinaryRuntimeTmpDir());
  const tmpDir = binaryTempManager.directory;
  return {
    ...process.env,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    PYINSTALLER_TEMP: tmpDir,
    ...extraEnv
  };
}

// Resolves a managed runtime binary from the persistent web cache.
function resolveManagedCacheBin(baseName) {
  if (!webBinariesEnabled()) return null;

  const toolKey = baseName === "yt-dlp" ? "ytdlp" : baseName;
  const meta = readJsonFile(WEB_META_FILE, {});
  const metaEntry =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? meta[toolKey]
      : null;
  const fixedManagedPath = path.join(WEB_CACHE_DIR, pickExeName(baseName));
  const usesFixedWindowsMkvToolPath =
    process.platform === "win32" &&
    (baseName === "mkvmerge" || baseName === "mkvpropedit");
  const candidates = [
    fixedManagedPath,
    !usesFixedWindowsMkvToolPath && metaEntry?.path
      ? path.resolve(String(metaEntry.path))
      : null,
    !usesFixedWindowsMkvToolPath &&
    toolKey === "mkvpropedit" &&
    meta?.mkvmerge?.helperPath
      ? path.resolve(String(meta.mkvmerge.helperPath))
      : null
  ].filter(Boolean);

  for (const candidate of [...new Set(candidates)]) {
    if (isPackagedElectron && ["ffmpeg", "ffprobe"].includes(baseName) &&
        path.dirname(path.resolve(candidate)) !== path.resolve(WEB_CACHE_DIR)) continue;
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  return null;
}

const DYNAMIC_BINARY_TOOL_LABELS = {
  ffmpeg: "ffmpeg / ffprobe",
  mkvmerge: "mkvmerge",
  ytdlp: "yt-dlp",
  deno: "deno"
};

// Creates default per-tool runtime binary status.
function createDynamicBinaryToolState(toolKey) {
  return {
    label: DYNAMIC_BINARY_TOOL_LABELS[toolKey] || toolKey,
    status: "idle",
    message: "",
    updatedAt: null
  };
}

// Creates default runtime binary status snapshot.
function createDynamicBinariesStatus() {
  const tools = {};
  for (const toolKey of Object.keys(DYNAMIC_BINARY_TOOL_LABELS)) {
    tools[toolKey] = createDynamicBinaryToolState(toolKey);
  }

  return {
    webEnabled: webBinariesEnabled(),
    active: false,
    phase: webBinariesEnabled() ? "idle" : "disabled",
    currentTool: null,
    currentToolLabel: "",
    message: "",
    startedAt: null,
    completedAt: webBinariesEnabled() ? null : Date.now(),
    updatedAt: Date.now(),
    tools
  };
}

let dynamicBinariesStatus = createDynamicBinariesStatus();
// Tools that were already usable when the current run started.
let toolsPresentAtStart = new Set();
const WORKING_TOOL_STATES = new Set(["checking", "downloading", "extracting", "verifying"]);

// The programs behind each tool, with the paths in use right now.
function listToolFiles(toolKey) {
  switch (toolKey) {
    case "ffmpeg": return [
      { name: "ffmpeg", env: "FFMPEG_BIN", path: FFMPEG_BIN },
      { name: "ffprobe", env: "FFPROBE_BIN", path: FFPROBE_BIN }
    ];
    case "mkvmerge": return [
      { name: "mkvmerge", env: "MKVMERGE_BIN", path: MKVMERGE_BIN },
      { name: "mkvpropedit", env: "MKVPROPEDIT_BIN", path: MKVPROPEDIT_BIN }
    ];
    case "ytdlp": return [{ name: "yt-dlp", env: "YTDLP_BIN", path: YTDLP_BIN }];
    case "deno": return [{ name: "deno", env: "DENO_BIN", path: DENO_BIN }];
    default: return [];
  }
}

// Returns the full path of an installed program, or null when it is missing.
function locateBinary(binPath) {
  const value = String(binPath || "").trim();
  if (!value) return null;
  const located = path.basename(value) === value ? findOnPath(value) : path.resolve(value);
  if (!isExecutable(located)) return null;
  try { return fs.statSync(located).isFile() ? located : null; } catch { return null; }
}

function isToolPresent(toolKey) {
  return listToolFiles(toolKey).every((file) => locateBinary(file.path));
}

function describeToolSource(files) {
  if (files.some((file) => String(process.env[file.env] || "").trim())) return "configured";
  const dir = path.dirname(path.resolve(String(files[0]?.path || "")));
  if (dir === path.resolve(WEB_CACHE_DIR)) return "managed";
  if ([PACKAGED_BIN_DIR, DEV_BIN_DIR].filter(Boolean).some((root) => dir === path.resolve(root))) return "bundled";
  return "system";
}

// Adds what the setup window shows: file locations and whether it is usable.
function describeTool(toolKey, state) {
  const files = listToolFiles(toolKey);
  const located = files.map((file) => ({ name: file.name, path: locateBinary(file.path) || file.path, exists: !!locateBinary(file.path) }));
  const present = located.every((file) => file.exists);
  // While a tool is being replaced its files may be half written, so only
  // count it as usable when it already was before this run.
  const working = dynamicBinariesStatus.active && WORKING_TOOL_STATES.has(state.status);
  return {
    ...state,
    source: describeToolSource(files),
    files: located,
    available: present && !state.broken && (!working || toolsPresentAtStart.has(toolKey))
  };
}

// Returns a detached runtime binary status snapshot.
export function getDynamicBinariesStatus() {
  const tools = Object.fromEntries(
    Object.entries(dynamicBinariesStatus.tools || {}).map(([toolKey, value]) => [toolKey, describeTool(toolKey, value)])
  );
  return {
    ...dynamicBinariesStatus,
    folder: WEB_CACHE_DIR,
    missing: Object.keys(tools).filter((toolKey) => !tools[toolKey].available),
    tools
  };
}

// Resets runtime binary status for a new initialization cycle.
function resetDynamicBinariesStatus(force = false) {
  dynamicBinariesStatus = createDynamicBinariesStatus();
  dynamicBinariesStatus.startedAt = Date.now();
  dynamicBinariesStatus.updatedAt = Date.now();

  if (!webBinariesEnabled()) {
    dynamicBinariesStatus.message = "Web-managed binaries are disabled";
    return;
  }

  dynamicBinariesStatus.active = true;
  dynamicBinariesStatus.phase = "checking";
  dynamicBinariesStatus.message = force
    ? "Refreshing runtime binaries"
    : "Checking runtime binaries";
}

// Updates overall runtime binary status fields.
function updateDynamicBinariesStatus(patch = {}) {
  dynamicBinariesStatus = {
    ...dynamicBinariesStatus,
    ...patch,
    updatedAt: Date.now()
  };
}

// Marks a runtime binary task as active.
function startDynamicBinaryTask(toolKey, phase, message = "") {
  const label = DYNAMIC_BINARY_TOOL_LABELS[toolKey] || toolKey;
  const now = Date.now();
  dynamicBinariesStatus = {
    ...dynamicBinariesStatus,
    active: true,
    phase,
    currentTool: toolKey,
    currentToolLabel: label,
    message: message || dynamicBinariesStatus.message,
    completedAt: null,
    updatedAt: now,
    tools: {
      ...dynamicBinariesStatus.tools,
      [toolKey]: {
        ...(dynamicBinariesStatus.tools?.[toolKey] || createDynamicBinaryToolState(toolKey)),
        label,
        status: phase,
        message: message || "",
        downloaded: 0,
        total: 0,
        speed: 0,
        attempt: 1,
        updatedAt: now
      }
    }
  };
}

// Reports progress of the tool being worked on; a phase moves it to its next
// step (downloading → extracting → verifying).
function updateCurrentBinaryTask(patch = {}, phase = "") {
  const toolKey = dynamicBinariesStatus.currentTool;
  if (!toolKey) return;
  const now = Date.now();
  dynamicBinariesStatus = {
    ...dynamicBinariesStatus,
    ...(phase ? { phase } : {}),
    updatedAt: now,
    tools: {
      ...dynamicBinariesStatus.tools,
      [toolKey]: {
        ...dynamicBinariesStatus.tools[toolKey],
        ...patch,
        ...(phase ? { status: phase, speed: 0 } : {}),
        updatedAt: now
      }
    }
  };
}

// Marks a runtime binary task as finished.
function finishDynamicBinaryTask(toolKey, status, message = "", patch = {}) {
  const label = DYNAMIC_BINARY_TOOL_LABELS[toolKey] || toolKey;
  const now = Date.now();
  const isCurrentTool = dynamicBinariesStatus.currentTool === toolKey;
  dynamicBinariesStatus = {
    ...dynamicBinariesStatus,
    phase: dynamicBinariesStatus.active ? "checking" : dynamicBinariesStatus.phase,
    currentTool: isCurrentTool ? null : dynamicBinariesStatus.currentTool,
    currentToolLabel: isCurrentTool ? "" : dynamicBinariesStatus.currentToolLabel,
    updatedAt: now,
    tools: {
      ...dynamicBinariesStatus.tools,
      [toolKey]: {
        ...(dynamicBinariesStatus.tools?.[toolKey] || createDynamicBinaryToolState(toolKey)),
        label,
        speed: 0,
        ...patch,
        status,
        message: message || "",
        updatedAt: now
      }
    }
  };
}

// Reads json metadata file for web binary cache.
function readJsonFile(filePath, fallbackValue) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
  }
  return fallbackValue;
}

// Reads the current dynamic binary metadata snapshot.
export function getDynamicBinaryMetadata(key = null) {
  const meta = readJsonFile(WEB_META_FILE, {});
  if (!key) return meta;
  return meta?.[key] || null;
}

// Persists json metadata file for web binary cache.
async function writeJsonFile(filePath, value) {
  const target = assertPathWithinAny(filePath, [WEB_CACHE_DIR]);
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  // Target is confined to WEB_CACHE_DIR; remote metadata cannot choose the filesystem destination.
  await fs.promises.writeFile(target, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
}

// Creates fetch timeout wrapper for web binary cache.
async function fetchWithTimeout(url, init = {}, timeoutMs = WEB_TIMEOUT_MS) {
  if (typeof fetch !== "function") {
    throw new Error("fetch API is not available in this Node.js runtime");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

const TRUSTED_BINARY_HOSTS = new Set([
  "github.com", "api.github.com", "objects.githubusercontent.com",
  "github-releases.githubusercontent.com", "release-assets.githubusercontent.com",
  "mkvtoolnix.download"
]);
const MAX_BINARY_DOWNLOAD_BYTES = Math.max(10 * 1024 * 1024, Number(process.env.GHARMONIZE_BINARY_MAX_BYTES || 2 * 1024 * 1024 * 1024));

function normalizeSha256Digest(raw) {
  const value = String(raw || "").trim().toLowerCase().replace(/^sha256:/, "");
  return /^[0-9a-f]{64}$/.test(value) ? value : "";
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

function assertTrustedBinaryUrl(rawUrl) {
  const parsed = new URL(String(rawUrl || ""));
  if (parsed.protocol !== "https:") throw new Error("Runtime binaries must be downloaded over HTTPS");
  if (!TRUSTED_BINARY_HOSTS.has(parsed.hostname) && process.env.GHARMONIZE_ALLOW_UNVERIFIED_BINARY_URLS !== "1") {
    throw new Error(`Untrusted runtime binary host: ${parsed.hostname}`);
  }
}

// One attempt of downloadToFile(); reports bytes and speed while it runs.
async function downloadOnce(url, filePath, headers) {
  const res = await fetchWithTimeout(url, { headers, redirect: "follow" }, Math.max(WEB_TIMEOUT_MS, 20_000));
  if (!res.ok || !res.body) {
    throw Object.assign(new Error(`Download failed (${res.status} ${res.statusText})`), { httpStatus: res.status });
  }
  assertTrustedBinaryUrl(res.url || url);

  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_BINARY_DOWNLOAD_BYTES) throw new Error(`Runtime binary exceeds download size limit (${declared} bytes)`);

  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const total = res.headers.get("content-encoding") ? 0 : declared;
  const meter = createSpeedMeter();
  updateCurrentBinaryTask({ downloaded: 0, total, speed: 0 });
  const source = Readable.fromWeb(res.body);
  // A connection that stays open without sending anything would never end.
  const stallTimer = setTimeout(() => source.destroy(new Error("Download stalled")), DOWNLOAD_STALL_MS);
  source.on("data", (chunk) => {
    stallTimer.refresh();
    if (meter.add(chunk.length)) updateCurrentBinaryTask({ downloaded: meter.bytes, speed: meter.speed });
    if (meter.bytes > MAX_BINARY_DOWNLOAD_BYTES) source.destroy(new Error("Runtime binary exceeds download size limit"));
  });
  try {
    await pipeline(source, fs.createWriteStream(filePath, { mode: 0o600 }));
  } finally {
    clearTimeout(stallTimer);
  }
  updateCurrentBinaryTask({ downloaded: meter.bytes, total: total || meter.bytes, speed: meter.speed });
}

// Downloads a runtime binary/archive with origin, size and optional SHA-256 verification.
async function downloadToFile(url, filePath, headers = HTTP_HEADERS, expectedDigest = "") {
  assertTrustedBinaryUrl(url);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await downloadOnce(url, filePath, headers);
      break;
    } catch (error) {
      await fs.promises.rm(filePath, { force: true }).catch(() => {});
      if (attempt >= DOWNLOAD_ATTEMPTS || !isRetryableDownloadError(error)) throw error;
      console.warn(`[binaries] download interrupted (${error.message}); trying again`);
      updateCurrentBinaryTask({ attempt: attempt + 1, downloaded: 0, speed: 0 });
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }

  const expected = normalizeSha256Digest(expectedDigest);
  if (expected) {
    const actual = await sha256File(filePath);
    if (actual !== expected) {
      await fs.promises.rm(filePath, { force: true }).catch(() => {});
      throw new Error(`SHA-256 mismatch for runtime binary (expected ${expected}, got ${actual})`);
    }
  }
  updateCurrentBinaryTask({ installed: true });
}

// Returns latest release payload from GitHub for web binary cache.
async function fetchLatestRelease(ownerRepo) {
  const url = `https://api.github.com/repos/${ownerRepo}/releases/latest`;
  const res = await fetchWithTimeout(url, { headers: GH_HEADERS });
  if (!res.ok) {
    throw new Error(`GitHub API failed (${res.status} ${res.statusText})`);
  }

  const payload = await res.json();
  if (!payload || typeof payload !== "object") {
    throw new Error("GitHub API returned an invalid release payload");
  }
  return payload;
}

// Returns latest release tag from GitHub for web binary cache.
async function fetchLatestTag(ownerRepo) {
  const payload = await fetchLatestRelease(ownerRepo);
  const tag = String(payload?.tag_name || "").trim();
  if (!tag) {
    throw new Error("GitHub API returned empty tag_name");
  }
  return tag;
}

// Returns the current MKVToolNix version from the official latest release feed.
async function fetchLatestMkvToolNixVersion() {
  const url = "https://mkvtoolnix.download/latest-release.json";
  const res = await fetchWithTimeout(url, {
    headers: {
      ...HTTP_HEADERS,
      "Accept": "application/json"
    }
  });

  if (!res.ok) {
    throw new Error(`MKVToolNix release feed failed (${res.status} ${res.statusText})`);
  }

  const payload = await res.json();
  const version = String(
    payload?.["mkvtoolnix-releases"]?.["latest-source"]?.version || ""
  ).trim();

  if (!version) {
    throw new Error("MKVToolNix release feed returned an empty version");
  }

  return version;
}

// Extracts zip file for web binary cache.
async function extractZip(zipPath, outputDir) {
  updateCurrentBinaryTask({}, "extracting");
  if (process.platform === "win32") {
    const safeZip = String(zipPath).replace(/'/g, "''");
    const safeOut = String(outputDir).replace(/'/g, "''");
    const psArgs = [
      "-NoLogo",
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${safeZip}' -DestinationPath '${safeOut}' -Force`
    ];
    await execFileAsync("powershell", psArgs, { windowsHide: true });
    return;
  }

  await execFileAsync("unzip", ["-o", zipPath, "-d", outputDir], { windowsHide: true });
}

// Extracts tar file for web binary cache.
async function extractTar(archivePath, outputDir) {
  await execFileAsync("tar", ["-xf", archivePath, "-C", outputDir], { windowsHide: true });
}

// Extracts 7z file for web binary cache.
async function extract7z(archivePath, outputDir) {
  let lastError = null;

  for (const [tool, baseArgs] of WINDOWS_7Z_EXTRACTORS) {
    const args = baseArgs[0] === "-xf"
      ? [...baseArgs, archivePath, "-C", outputDir]
      : [...baseArgs, archivePath, `-o${outputDir}`];
    try {
      await execFileAsync(tool, args, { windowsHide: true });
      return;
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(lastError?.message || "No 7z extractor is available");
}

// Extracts an archive based on its file name for web binary cache.
async function extractArchive(archivePath, outputDir) {
  updateCurrentBinaryTask({}, "extracting");
  const fileName = path.basename(String(archivePath || "")).toLowerCase();
  if (fileName.endsWith(".zip")) {
    await extractZip(archivePath, outputDir);
    return;
  }
  if (fileName.endsWith(".tar.xz") || fileName.endsWith(".tar")) {
    await extractTar(archivePath, outputDir);
    return;
  }
  if (fileName.endsWith(".7z")) {
    await extract7z(archivePath, outputDir);
    return;
  }

  throw new Error(`Unsupported archive type: ${archivePath}`);
}

// Finds file recursively for web binary cache.
async function findFileRecursive(dir, fileName) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findFileRecursive(full, fileName).catch(() => null);
      if (found) return found;
      continue;
    }
    if (entry.name === fileName) {
      return full;
    }
  }
  throw new Error(`${fileName} not found in archive`);
}

// Finds first existing file from a list of candidate names.
async function findFirstFileRecursive(dir, fileNames = []) {
  let lastError = null;
  for (const fileName of fileNames) {
    try {
      return await findFileRecursive(dir, fileName);
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    lastError?.message ||
    `None of the requested files were found: ${fileNames.join(", ")}`
  );
}

// Checks whether binary is executable for web binary cache.
function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Verifies executable by running version command.
async function verifyBinary(binaryPath, args = ["--version"]) {
  await execFileAsync(binaryPath, args, {
    timeout: BINARY_VERIFY_TIMEOUT_MS,
    windowsHide: true,
    env: getBinaryRuntimeEnv()
  });
}

// Checks whether a version command produced a recognizable tool version line.
function hasRecognizableVersionOutput(toolName, stdout = "", stderr = "") {
  const lines = `${stdout || ""}\n${stderr || ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !/^\/tmp\/appimage_extracted/i.test(line))
    .filter((line) => !/^\/tmp\/\.mount_/i.test(line));

  const patterns = {
    ffmpeg: /^ffmpeg version\s+/i,
    ffprobe: /^ffprobe version\s+/i,
    mkvmerge: /^mkvmerge v/i,
    mkvpropedit: /^mkvpropedit v/i,
    "yt-dlp": /^\d{4}\.\d{2}\.\d{2}/,
    deno: /^deno\s+/i
  };

  const matcher = patterns[toolName];
  if (!matcher) {
    return lines.length > 0;
  }

  return lines.some((line) => matcher.test(line));
}

// Verifies executable and requires a recognizable version line in the output.
async function verifyVersionedBinary(
  binaryPath,
  toolName,
  args = ["--version"]
) {
  const { stdout, stderr } = await execFileAsync(binaryPath, args, {
    timeout: BINARY_VERIFY_TIMEOUT_MS,
    windowsHide: true,
    env: getBinaryRuntimeEnv()
  });

  if (!hasRecognizableVersionOutput(toolName, stdout, stderr)) {
    throw new Error(`${toolName} version output is invalid`);
  }
}

// Sanitizes tag for file naming in web binary cache.
function sanitizeTag(tag) {
  return String(tag || "").replace(/[^A-Za-z0-9._-]/g, "_");
}

// Removes stale versioned binaries and temp artifacts from cache.
async function pruneVersionedFiles(prefix, keepPaths = []) {
  const keepNames = new Set(
    (Array.isArray(keepPaths) ? keepPaths : [keepPaths])
      .filter(Boolean)
      .map((keepPath) => path.basename(keepPath))
  );
  const entries = await fs.promises.readdir(WEB_CACHE_DIR, { withFileTypes: true }).catch(() => []);

  for (const entry of entries) {
    if (!entry.name.startsWith(prefix)) continue;
    if (keepNames.has(entry.name)) continue;
    const full = path.join(WEB_CACHE_DIR, entry.name);
    await fs.promises.rm(full, { recursive: true, force: true }).catch(() => {});
  }
}

// Picks release asset by platform+arch.
function pickReleaseAsset(map) {
  const byPlatform = map?.[process.platform];
  if (!byPlatform) return null;
  return byPlatform[process.arch] || null;
}

// Resolves matching release asset from a GitHub release payload.
function resolveReleaseAsset(release, matcher) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  if (!matcher) return null;

  if (matcher instanceof RegExp) {
    return assets.find((asset) => matcher.test(String(asset?.name || ""))) || null;
  }

  return assets.find((asset) => String(asset?.name || "") === String(matcher)) || null;
}


// Compares dotted numeric versions such as 8.1 and 7.1.
function compareNumericVersionsDesc(a, b) {
  const aa = String(a || "").split(".").map((n) => Number(n) || 0);
  const bb = String(b || "").split(".").map((n) => Number(n) || 0);
  const len = Math.max(aa.length, bb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (bb[i] || 0) - (aa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Selects the newest BtbN release-branch asset for the current platform.
// Unlike the old broad matcher, this deliberately excludes "master-latest".
function resolveStableFfmpegAsset(release) {
  const target = FFMPEG_RELEASE_TARGETS?.[process.platform]?.[process.arch];
  if (!target) return null;

  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const escapedToken = target.token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedExt = target.extension.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const releaseRe = new RegExp(
    `^ffmpeg-n(\\d+(?:\\.\\d+)+)-latest-${escapedToken}-gpl(?:-[0-9.]+)?${escapedExt}$`,
    "i"
  );

  const candidates = assets
    .map((asset) => {
      const name = String(asset?.name || "");
      if (/shared/i.test(name)) return null;
      const match = name.match(releaseRe);
      if (!match) return null;
      return { asset, version: match[1] };
    })
    .filter(Boolean)
    .sort((a, b) => compareNumericVersionsDesc(a.version, b.version));

  return candidates[0]?.asset || null;
}

// Selects BtbN master only when the user explicitly opts in.
function resolveMasterFfmpegAsset(release) {
  const target = FFMPEG_RELEASE_TARGETS?.[process.platform]?.[process.arch];
  if (!target) return null;
  const expected = `ffmpeg-master-latest-${target.token}-gpl${target.extension}`.toLowerCase();
  return (Array.isArray(release?.assets) ? release.assets : [])
    .find((asset) => String(asset?.name || "").toLowerCase() === expected) || null;
}

function resolvePreferredFfmpegAsset(release, channel = getFfmpegChannel()) {
  if (channel === "master") {
    return resolveMasterFfmpegAsset(release);
  }
  return resolveStableFfmpegAsset(release);
}

// Runs a binary while preserving stderr even for non-zero exits.
async function execFileCapture(binaryPath, args = [], timeout = 8000) {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      timeout,
      windowsHide: true,
      env: getBinaryRuntimeEnv(),
      maxBuffer: 4 * 1024 * 1024
    });
    return { code: 0, stdout: String(stdout || ""), stderr: String(stderr || "") };
  } catch (error) {
    return {
      code: Number.isInteger(error?.code) ? error.code : 1,
      stdout: String(error?.stdout || ""),
      stderr: String(error?.stderr || error?.message || "")
    };
  }
}

function summarizeNvencProbeDetail(detail) {
  const lines = String(detail || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "";

  const preferredPatterns = [
    /Driver does not support the required nvenc API version/i,
    /minimum required Nvidia driver/i,
    /required nvenc API/i,
    /Cannot load libnvidia-encode/i,
    /Cannot load libcuda/i,
    /CUDA_ERROR/i,
    /No capable devices/i,
    /Error while opening encoder/i
  ];

  for (const pattern of preferredPatterns) {
    const line = lines.find((item) => pattern.test(item));
    if (line) return line;
  }
  return lines[lines.length - 1];
}

function isNvencApiCompatibilityFailure(detail) {
  return /Driver does not support the required nvenc API version|minimum required Nvidia driver|required nvenc API/i
    .test(String(detail || ""));
}

// Lightweight hardware validation used only for FFmpeg activation/rollback.
// h264_nvenc is a good canary because every NVENC-capable NVIDIA generation
// supported by Gharmonize exposes H.264 encode even when HEVC/AV1 differs.
async function probeH264Nvenc(ffmpegPath) {
  const encoders = await execFileCapture(ffmpegPath, ["-hide_banner", "-encoders"], 8000);
  if (encoders.code !== 0) {
    return {
      listed: false,
      ok: false,
      code: encoders.code,
      detail: summarizeNvencProbeDetail(encoders.stderr)
    };
  }

  const encoderText = `${encoders.stdout}\n${encoders.stderr}`;
  if (!/\bh264_nvenc\b/i.test(encoderText)) {
    return { listed: false, ok: false, code: 0, detail: "h264_nvenc is not listed" };
  }

  const probe = await execFileCapture(ffmpegPath, [
    "-hide_banner",
    "-loglevel", "verbose",
    "-f", "lavfi",
    "-i", "color=c=black:s=128x128:r=30:d=0.1",
    "-an",
    "-c:v", "h264_nvenc",
    "-t", "0.1",
    "-f", "null",
    "-"
  ], 10000);

  return {
    listed: true,
    ok: probe.code === 0,
    code: probe.code,
    detail: summarizeNvencProbeDetail(probe.stderr),
    availableApi: nvencAvailableApi(probe.stderr),
    rawDetail: String(probe.stderr || "").split(/\r?\n/).slice(-24).join("\n").trim()
  };
}

async function inspectFfmpegPair(ffmpegPath, ffprobePath, assetName = "") {
  const result = {
    basic: false,
    nvenc: { listed: false, ok: false, code: null, detail: "" }
  };

  if (!isExecutable(ffmpegPath) || !isExecutable(ffprobePath)) {
    return result;
  }

  try {
    await verifyVersionedBinary(ffmpegPath, "ffmpeg", ["-version"]);
    await verifyVersionedBinary(ffprobePath, "ffprobe", ["-version"]);
    const software = await execFileCapture(ffmpegPath, [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      "anullsrc=r=48000:cl=stereo", "-t", "0.1", "-c:a", "pcm_s16le", "-f", "null", "-"
    ]);
    if (software.code !== 0) throw new Error(software.stderr || "FFmpeg software conversion probe failed");
    result.basic = true;
  } catch (error) {
    result.basicError = String(error?.message || error);
    return result;
  }

  result.nvenc = await probeH264Nvenc(ffmpegPath);
  result.sdkTier = ffmpegSdkTier(assetName);
  return result;
}

function activeFfmpegPairFromMeta(meta) {
  if (!meta?.ffmpeg?.path || !meta?.ffprobe?.path) return null;
  return {
    ffmpegPath: meta.ffmpeg.path,
    ffprobePath: meta.ffprobe.path,
    tag: meta.ffmpeg.tag || meta.ffprobe.tag || "",
    source: meta.ffmpeg.source || "legacy",
    assetName: meta.ffmpeg.assetName || "",
    validation: meta.ffmpeg.validation || null
  };
}

function lastKnownGoodPairFromMeta(meta) {
  const lkg = meta?.ffmpegLastKnownGood;
  if (!lkg?.ffmpegPath || !lkg?.ffprobePath) return null;
  return { ...lkg };
}

function pairPathsDiffer(a, b) {
  if (!a || !b) return true;
  return path.resolve(String(a.ffmpegPath)) !== path.resolve(String(b.ffmpegPath)) ||
    path.resolve(String(a.ffprobePath)) !== path.resolve(String(b.ffprobePath));
}


function fixedFfmpegPair(kind = "active") {
  const suffix = kind === "active" ? "" : `-${kind}`;
  return {
    ffmpegPath: path.join(WEB_CACHE_DIR, pickExeName(`ffmpeg${suffix}`)),
    ffprobePath: path.join(WEB_CACHE_DIR, pickExeName(`ffprobe${suffix}`))
  };
}

function pairUsesPaths(pair, expected) {
  if (!pair?.ffmpegPath || !pair?.ffprobePath) return false;
  return path.resolve(String(pair.ffmpegPath)) === path.resolve(expected.ffmpegPath) &&
    path.resolve(String(pair.ffprobePath)) === path.resolve(expected.ffprobePath);
}

function pairLivesInManagedCache(pair) {
  if (!pair?.ffmpegPath || !pair?.ffprobePath) return false;
  return path.dirname(path.resolve(String(pair.ffmpegPath))) === path.resolve(WEB_CACHE_DIR) &&
    path.dirname(path.resolve(String(pair.ffprobePath))) === path.resolve(WEB_CACHE_DIR);
}

async function migrateManagedFfmpegPair(pair, kind) {
  if (!pair || !pairLivesInManagedCache(pair)) return pair;
  const target = fixedFfmpegPair(kind);
  if (pairUsesPaths(pair, target)) return pair;
  if (!isExecutable(pair.ffmpegPath) || !isExecutable(pair.ffprobePath)) return pair;
  await copyExecutable(pair.ffmpegPath, target.ffmpegPath);
  await copyExecutable(pair.ffprobePath, target.ffprobePath);
  return { ...pair, ...target };
}

async function persistLastKnownGoodPair(meta, pair, validation) {
  if (!pair?.ffmpegPath || !pair?.ffprobePath || !validation?.basic) return null;
  const target = fixedFfmpegPair("lkg");
  if (!pairUsesPaths(pair, target)) {
    await copyExecutable(pair.ffmpegPath, target.ffmpegPath);
    await copyExecutable(pair.ffprobePath, target.ffprobePath);
  }
  const saved = { ...pair, ...target };
  setLastKnownGoodMetadata(meta, saved, validation);
  return saved;
}

function validationAllowsActivation(candidateValidation, baselineValidation = null) {
  if (!candidateValidation?.basic) {
    return { ok: false, reason: candidateValidation?.basicError || "basic FFmpeg validation failed" };
  }

  if (baselineValidation?.nvenc?.ok && !candidateValidation?.nvenc?.ok) {
    return {
      ok: false,
      reason: `NVENC regression: ${candidateValidation?.nvenc?.detail || "h264_nvenc runtime probe failed"}`
    };
  }

  // On a first install/migration there may be no LKG yet. An explicit NVENC
  // API/driver mismatch means we know this candidate is incompatible with the
  // NVIDIA runtime that is actually present, so do not activate it.
  if (
    candidateValidation?.nvenc?.listed &&
    !candidateValidation?.nvenc?.ok &&
    isNvencApiCompatibilityFailure(
      `${candidateValidation?.nvenc?.detail || ""}\n${candidateValidation?.nvenc?.rawDetail || ""}`
    )
  ) {
    return {
      ok: false,
      reason: candidateValidation?.nvenc?.detail || "NVENC API/driver compatibility failure"
    };
  }

  return { ok: true, reason: "" };
}

async function inspectPairMaybe(pair) {
  if (!pair?.ffmpegPath || !pair?.ffprobePath) return null;
  const validation = await inspectFfmpegPair(pair.ffmpegPath, pair.ffprobePath, pair.assetName);
  return { ...pair, validation };
}

async function findCompatibleLocalFfmpegPair(excludePaths = []) {
  const excluded = new Set(excludePaths.filter(Boolean).map((p) => path.resolve(String(p))));
  const candidates = [];

  const addPair = (ffmpegPath, ffprobePath, source) => {
    if (!ffmpegPath || !ffprobePath) return;
    const resolved = path.resolve(String(ffmpegPath));
    if (excluded.has(resolved)) return;
    if (candidates.some((item) => path.resolve(String(item.ffmpegPath)) === resolved)) return;
    candidates.push({ ffmpegPath, ffprobePath, tag: source, source });
  };

  if (PACKAGED_BIN_DIR) {
    addPair(
      path.join(PACKAGED_BIN_DIR, pickExeName("ffmpeg")),
      path.join(PACKAGED_BIN_DIR, pickExeName("ffprobe")),
      "packaged"
    );
  }

  if (!isPackagedElectron) {
    addPair(
      path.join(DEV_BIN_DIR, pickExeName("ffmpeg")),
      path.join(DEV_BIN_DIR, pickExeName("ffprobe")),
      "development"
    );
    addPair(
      findOnPath(pickExeName("ffmpeg")),
      findOnPath(pickExeName("ffprobe")),
      "system"
    );
  }

  for (const pair of candidates) {
    if (!isExecutable(pair.ffmpegPath) || !isExecutable(pair.ffprobePath)) continue;
    const inspected = await inspectPairMaybe(pair);
    if (inspected?.validation?.basic && inspected?.validation?.nvenc?.ok) {
      return inspected;
    }
  }

  return null;
}

function setActiveFfmpegMetadata(meta, pair, validation, extra = {}) {
  setMetaEntry(meta, "ffmpeg", {
    tag: pair.tag,
    path: pair.ffmpegPath,
    source: pair.source || "btbn-stable",
    assetName: pair.assetName || "",
    validation,
    ...extra
  });
  setMetaEntry(meta, "ffprobe", {
    tag: pair.tag,
    path: pair.ffprobePath,
    source: pair.source || "btbn-stable",
    assetName: pair.assetName || "",
    ...extra
  });
}

function setLastKnownGoodMetadata(meta, pair, validation) {
  if (!pair?.ffmpegPath || !pair?.ffprobePath || !validation?.basic) return;
  meta.ffmpegLastKnownGood = {
    tag: pair.tag || "",
    ffmpegPath: pair.ffmpegPath,
    ffprobePath: pair.ffprobePath,
    source: pair.source || "unknown",
    assetName: pair.assetName || "",
    validation,
    savedAt: Date.now()
  };
}

async function pruneFfmpegCache(meta) {
  const active = activeFfmpegPairFromMeta(meta);
  const lkg = lastKnownGoodPairFromMeta(meta);
  await pruneVersionedFiles("ffmpeg-", [active?.ffmpegPath, lkg?.ffmpegPath]);
  await pruneVersionedFiles("ffprobe-", [active?.ffprobePath, lkg?.ffprobePath]);
}

// Updates metadata entry for web binary cache.
function setMetaEntry(meta, key, value) {
  meta[key] = {
    ...value,
    checkedAt: Date.now()
  };
}

// Checks whether metadata entry is still fresh.
function isFresh(metaEntry) {
  if (!metaEntry?.checkedAt) return false;
  return (Date.now() - Number(metaEntry.checkedAt)) < WEB_TTL_MS;
}

// Returns archive suffix from asset name.
function archiveSuffixFromName(fileName) {
  const raw = String(fileName || "");
  if (raw.toLowerCase().endsWith(".tar.xz")) return ".tar.xz";
  return path.extname(raw) || "";
}

// Escapes value for a bash single-quoted string.
function shellQuote(value) {
  return `'${String(value || "").replace(/'/g, `'\\''`)}'`;
}

// Copies executable into the web cache.
async function copyExecutable(sourcePath, destPath) {
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  await fs.promises.rm(destPath, { force: true }).catch(() => {});
  await fs.promises.copyFile(sourcePath, destPath);
  if (process.platform !== "win32") {
    await fs.promises.chmod(destPath, 0o755).catch(() => {});
  }
}

// Writes executable text file into the web cache.
async function writeExecutableFile(filePath, content) {
  const target = assertPathWithinAny(filePath, [WEB_CACHE_DIR]);
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  // Target is confined to WEB_CACHE_DIR and the wrapper content is generated by Gharmonize.
  await fs.promises.writeFile(target, content, { encoding: "utf8", mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.promises.chmod(target, 0o700).catch(() => {});
  }
}

// Creates a Linux MKVToolNix wrapper script for AppImage execution.
async function writeMkvToolNixLinuxWrapper(wrapperPath, appImagePath, binaryName) {
  const content = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `APPIMAGE_PATH=${shellQuote(appImagePath)}`,
    `BINARY_NAME=${shellQuote(binaryName)}`,
    "EXTRACT_ROOT=\"${APPIMAGE_PATH}.root\"",
    "APPDIR=\"${EXTRACT_ROOT}/squashfs-root\"",
    "BIN_PATH=\"${EXTRACT_ROOT}/squashfs-root/usr/bin/${BINARY_NAME}\"",
    "",
    "if [ ! -x \"$BIN_PATH\" ]; then",
    "  LOCK_DIR=\"${EXTRACT_ROOT}.lock\"",
    "  while ! mkdir \"$LOCK_DIR\" 2>/dev/null; do",
    "    if [ -x \"$BIN_PATH\" ]; then",
    "      break",
    "    fi",
    "    sleep 1",
    "  done",
    "",
    "  if [ ! -x \"$BIN_PATH\" ]; then",
    "    TMP_DIR=\"${EXTRACT_ROOT}.tmp.$$\"",
    "    cleanup() {",
    "      rm -rf \"$TMP_DIR\"",
    "      rmdir \"$LOCK_DIR\" 2>/dev/null || true",
    "    }",
    "    trap cleanup EXIT",
    "    rm -rf \"$TMP_DIR\"",
    "    mkdir -p \"$TMP_DIR\"",
    "    (",
    "      cd \"$TMP_DIR\"",
    "      \"$APPIMAGE_PATH\" --appimage-extract >/dev/null 2>&1",
    "    )",
    "    rm -rf \"$EXTRACT_ROOT\"",
    "    mv \"$TMP_DIR\" \"$EXTRACT_ROOT\"",
    "    trap - EXIT",
    "    cleanup",
    "  else",
    "    rmdir \"$LOCK_DIR\" 2>/dev/null || true",
    "  fi",
    "fi",
    "",
    "export LD_LIBRARY_PATH=\"${APPDIR}/usr/lib${LD_LIBRARY_PATH:+:${LD_LIBRARY_PATH}}\"",
    "exec \"$BIN_PATH\" \"$@\""
  ].join("\n");

  await writeExecutableFile(wrapperPath, `${content}\n`);
}

// Reads the installed yt-dlp stable version from its version command.
async function readYtDlpVersion(binaryPath) {
  const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
    timeout: BINARY_VERIFY_TIMEOUT_MS,
    windowsHide: true,
    env: getBinaryRuntimeEnv()
  });
  return normalizeYtDlpVersion(`${stdout || ""}\n${stderr || ""}`);
}

// Ensures latest yt-dlp binary from web cache.
async function ensureLatestYtDlp(meta, options = {}) {
  const force = !!options.force;
  const asset = pickReleaseAsset(YTDLP_ASSETS);
  if (!asset) return null;

  let current = meta?.ytdlp;
  const fixedYtDlpPath = path.join(WEB_CACHE_DIR, pickExeName("yt-dlp"));
  if (current?.path && path.resolve(String(current.path)) !== path.resolve(fixedYtDlpPath) && isExecutable(current.path)) {
    await copyExecutable(current.path, fixedYtDlpPath);
    setMetaEntry(meta, "ytdlp", { ...current, path: fixedYtDlpPath });
    current = meta.ytdlp;
  }

  if (!force && current?.path && isExecutable(current.path) && isFresh(current)) {
    try {
      const installedVersion = await readYtDlpVersion(current.path);
      if (isSameYtDlpRelease(installedVersion, current.tag)) {
        await pruneVersionedFiles("yt-dlp-", []);
        return current.path;
      }
      console.warn(
        `[binaries] yt-dlp cache metadata mismatch: installed=${installedVersion || "unknown"} metadata=${current.tag || "unknown"}; refreshing`
      );
    } catch {
      // Continue to the release check when the cached binary cannot be verified.
    }
  }

  const release = await fetchLatestRelease("yt-dlp/yt-dlp");
  const tag = String(release?.tag_name || "").trim();
  if (!tag) throw new Error("yt-dlp release tag is missing");
  const releaseAsset = resolveReleaseAsset(release, asset);
  if (!releaseAsset?.browser_download_url) throw new Error(`yt-dlp release asset not found: ${asset}`);
  const finalPath = fixedYtDlpPath;

  if (isExecutable(finalPath)) {
    try {
      const installedVersion = await readYtDlpVersion(finalPath);
      if (isSameYtDlpRelease(installedVersion, tag)) {
        setMetaEntry(meta, "ytdlp", { tag, path: finalPath });
        await pruneVersionedFiles("yt-dlp-", []);
        return finalPath;
      }
      console.log(
        `[binaries] yt-dlp update available: ${installedVersion || "unknown"} -> ${normalizeYtDlpVersion(tag) || tag}`
      );
    } catch {
      // A broken cached binary is replaced only after the new download verifies.
    }
  }

  // Verify downloaded executables under their real allowlisted basename. The
  // safe process layer intentionally dispatches only fixed executable tokens,
  // so names such as "yt-dlp.download" must never be executed directly.
  const verifyDir = path.join(
    WEB_CACHE_DIR,
    `yt-dlp-verify-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`
  );
  const tmpPath = path.join(verifyDir, pickExeName("yt-dlp"));
  const url = releaseAsset.browser_download_url;

  await fs.promises.rm(verifyDir, { recursive: true, force: true }).catch(() => {});
  await fs.promises.mkdir(verifyDir, { recursive: true, mode: 0o700 });
  try {
    startDynamicBinaryTask("ytdlp", "downloading", "Downloading yt-dlp");
    await downloadToFile(url, tmpPath, HTTP_HEADERS, releaseAsset.digest);
    if (process.platform !== "win32") {
      await fs.promises.chmod(tmpPath, 0o755).catch(() => {});
    }
    updateCurrentBinaryTask({}, "verifying");
    const downloadedVersion = await readYtDlpVersion(tmpPath);
    if (!isSameYtDlpRelease(downloadedVersion, tag)) {
      throw new Error(
        `Downloaded yt-dlp version mismatch: expected ${normalizeYtDlpVersion(tag) || tag}, got ${downloadedVersion || "unknown"}`
      );
    }

    if (process.platform === "win32") {
      await fs.promises.rm(finalPath, { force: true }).catch(() => {});
    }
    await fs.promises.rename(tmpPath, finalPath);
    setMetaEntry(meta, "ytdlp", { tag, path: finalPath });
    await pruneVersionedFiles("yt-dlp-", []);
    return finalPath;
  } finally {
    await fs.promises.rm(verifyDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Reads the installed Deno stable version from its version command.
async function readDenoVersion(binaryPath) {
  const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
    timeout: BINARY_VERIFY_TIMEOUT_MS,
    windowsHide: true,
    env: getBinaryRuntimeEnv()
  });
  return normalizeDenoVersion(`${stdout || ""}\n${stderr || ""}`);
}

// Ensures latest deno binary from web cache.
async function ensureLatestDeno(meta, options = {}) {
  const force = !!options.force;
  const asset = pickReleaseAsset(DENO_ASSETS);
  if (!asset) return null;

  let current = meta?.deno;
  const fixedDenoPath = path.join(WEB_CACHE_DIR, pickExeName("deno"));
  if (current?.path && path.resolve(String(current.path)) !== path.resolve(fixedDenoPath) && isExecutable(current.path)) {
    await copyExecutable(current.path, fixedDenoPath);
    setMetaEntry(meta, "deno", { ...current, path: fixedDenoPath });
    current = meta.deno;
  }

  if (!force && current?.path && isExecutable(current.path) && isFresh(current)) {
    try {
      const installedVersion = await readDenoVersion(current.path);
      if (isSameDenoRelease(installedVersion, current.tag)) {
        await pruneVersionedFiles("deno-", []);
        return current.path;
      }
      console.warn(
        `[binaries] deno cache metadata mismatch: installed=${installedVersion || "unknown"} metadata=${current.tag || "unknown"}; refreshing`
      );
    } catch {
      // Continue to the release check when the cached binary cannot be verified.
    }
  }

  const release = await fetchLatestRelease("denoland/deno");
  const tag = String(release?.tag_name || "").trim();
  if (!tag) throw new Error("Deno release tag is missing");
  const releaseAsset = resolveReleaseAsset(release, asset);
  if (!releaseAsset?.browser_download_url) throw new Error(`Deno release asset not found: ${asset}`);
  const safeTag = sanitizeTag(tag);
  const finalPath = fixedDenoPath;

  if (isExecutable(finalPath)) {
    try {
      const installedVersion = await readDenoVersion(finalPath);
      if (isSameDenoRelease(installedVersion, tag)) {
        setMetaEntry(meta, "deno", { tag, path: finalPath });
        await pruneVersionedFiles("deno-", []);
        return finalPath;
      }
      console.log(
        `[binaries] deno update available: ${installedVersion || "unknown"} -> ${normalizeDenoVersion(tag) || tag}`
      );
    } catch {
      // A broken cached binary is replaced only after the new download verifies.
    }
  }

  const zipPath = path.join(WEB_CACHE_DIR, `deno-${safeTag}.zip`);
  const tmpZipPath = `${zipPath}.download`;
  const extractDir = path.join(WEB_CACHE_DIR, `deno-extract-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  // As with yt-dlp, Deno is verified using its real allowlisted basename in a
  // private staging directory instead of trying to execute "deno.download".
  const verifyDir = path.join(
    WEB_CACHE_DIR,
    `deno-verify-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`
  );
  const tmpExecutablePath = path.join(verifyDir, pickExeName("deno"));
  const url = releaseAsset.browser_download_url;

  await fs.promises.rm(tmpZipPath, { force: true }).catch(() => {});
  await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});
  await fs.promises.rm(verifyDir, { recursive: true, force: true }).catch(() => {});

  try {
    startDynamicBinaryTask("deno", "downloading", "Downloading deno");
    await downloadToFile(url, tmpZipPath, HTTP_HEADERS, releaseAsset.digest);
    await fs.promises.rename(tmpZipPath, zipPath);
    await fs.promises.mkdir(extractDir, { recursive: true });
    await fs.promises.mkdir(verifyDir, { recursive: true, mode: 0o700 });
    await extractZip(zipPath, extractDir);

    const exeName = pickExeName("deno");
    const extractedPath = await findFileRecursive(extractDir, exeName);
    await copyExecutable(extractedPath, tmpExecutablePath);
    updateCurrentBinaryTask({}, "verifying");
    const downloadedVersion = await readDenoVersion(tmpExecutablePath);
    if (!isSameDenoRelease(downloadedVersion, tag)) {
      throw new Error(
        `Downloaded Deno version mismatch: expected ${normalizeDenoVersion(tag) || tag}, got ${downloadedVersion || "unknown"}`
      );
    }

    if (process.platform === "win32") {
      await fs.promises.rm(finalPath, { force: true }).catch(() => {});
    }
    await fs.promises.rename(tmpExecutablePath, finalPath);
    setMetaEntry(meta, "deno", { tag, path: finalPath });
    await pruneVersionedFiles("deno-", []);
    return finalPath;
  } finally {
    await fs.promises.rm(tmpZipPath, { force: true }).catch(() => {});
    await fs.promises.rm(zipPath, { force: true }).catch(() => {});
    await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(verifyDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Desktop rollback metadata must never reintroduce a previously chosen host
// binary. Explicit administrator *_BIN settings still take precedence.
function allowedDesktopFfmpegPair(pair) {
  if (!isPackagedElectron || !pair) return pair;
  const roots = [WEB_CACHE_DIR, PACKAGED_BIN_DIR].filter(Boolean).map((dir) => path.resolve(dir));
  return [pair.ffmpegPath, pair.ffprobePath].every((file) =>
    file && roots.includes(path.dirname(path.resolve(String(file))))
  ) ? pair : null;
}

async function downloadNvencCompatibleArchive(latestRelease, rejectedAsset, availableApi) {
  const target = FFMPEG_RELEASE_TARGETS?.[process.platform]?.[process.arch];
  // Older release branches can retain an older NVIDIA SDK while still getting
  // current FFmpeg fixes. Prefer these before falling back to old snapshots.
  // Nothing is assumed compatible until the runtime encoding probe passes.
  async function* candidates() {
    const branches = compatibilityFfmpegAssets(latestRelease, target, availableApi)
      .filter((asset) => asset.name !== rejectedAsset.name)
      .slice(0, 3);
    for (const asset of branches) yield { release: latestRelease, asset };
    if (branches.length === 3) return;
    const response = await fetchWithTimeout(
      "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases?per_page=30",
      { headers: GH_HEADERS }
    );
    if (!response.ok) throw new Error(`FFmpeg archive discovery failed (${response.status})`);
    yield* archivedFfmpegCandidates(await response.json(), latestRelease, target, {
      bySdk: true, availableApi
    }).slice(0, 3 - branches.length);
  }
  let lastError;
  for await (const { release, asset } of candidates()) {
    const tag = sanitizeTag(release.tag_name);
    const archive = path.join(WEB_CACHE_DIR, `ffmpeg-compat-${tag}${archiveSuffixFromName(asset.name)}`);
    const extractDir = await fs.promises.mkdtemp(path.join(WEB_CACHE_DIR, "ffmpeg-compat-extract-"));
    const pair = { ...fixedFfmpegPair("candidate"), tag, source: "btbn-compatible", assetName: asset.name };
    try {
      console.log(`[binaries] Downloading NVENC compatibility candidate: ${asset.name}`);
      startDynamicBinaryTask("ffmpeg", "downloading", "Downloading NVENC-compatible ffmpeg / ffprobe candidate");
      await downloadToFile(asset.browser_download_url, archive, HTTP_HEADERS, asset.digest);
      await extractArchive(archive, extractDir);
      await copyExecutable(await findFileRecursive(extractDir, pickExeName("ffmpeg")), pair.ffmpegPath);
      await copyExecutable(await findFileRecursive(extractDir, pickExeName("ffprobe")), pair.ffprobePath);
      updateCurrentBinaryTask({}, "verifying");
      const validation = await inspectFfmpegPair(pair.ffmpegPath, pair.ffprobePath, asset.name);
      if (validation.basic && validation.nvenc.ok) {
        console.log(`[binaries] NVENC compatibility candidate passed: ${asset.name}`);
        return { ...pair, validation };
      }
      throw new Error(validation.basicError || validation.nvenc.detail || "NVENC encoding probe failed");
    } catch (error) {
      lastError = error;
      console.warn(`[binaries] NVENC compatibility candidate rejected: ${asset.name}: ${error.message}`);
      await fs.promises.rm(pair.ffmpegPath, { force: true }).catch(() => {});
      await fs.promises.rm(pair.ffprobePath, { force: true }).catch(() => {});
    } finally {
      await fs.promises.rm(archive, { force: true }).catch(() => {});
      await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw new Error(`No archived FFmpeg pair passed the NVENC runtime probe: ${lastError?.message || "no verified archive available"}`);
}

// Ensures a tested BtbN FFmpeg release build and preserves a last-known-good pair.
async function ensureLatestFfmpegTools(meta, options = {}) {
  const force = !!options.force;
  const ffmpegChannel = getFfmpegChannel();
  let currentPair = allowedDesktopFfmpegPair(activeFfmpegPairFromMeta(meta));
  let lkgPair = allowedDesktopFfmpegPair(lastKnownGoodPairFromMeta(meta));

  const migratedCurrent = await migrateManagedFfmpegPair(currentPair, "active");
  if (migratedCurrent && currentPair && pairPathsDiffer(migratedCurrent, currentPair)) {
    setActiveFfmpegMetadata(meta, migratedCurrent, currentPair.validation || meta?.ffmpeg?.validation || null, {
      channel: meta?.ffmpeg?.channel || meta?.ffmpeg?.source || migratedCurrent.source || "legacy-migrated"
    });
    currentPair = migratedCurrent;
  }
  const migratedLkg = await migrateManagedFfmpegPair(lkgPair, "lkg");
  if (migratedLkg && lkgPair && pairPathsDiffer(migratedLkg, lkgPair)) {
    setLastKnownGoodMetadata(meta, migratedLkg, lkgPair.validation || meta?.ffmpegLastKnownGood?.validation || null);
    lkgPair = migratedLkg;
  }

  const currentInspected = currentPair && isExecutable(currentPair.ffmpegPath) && isExecutable(currentPair.ffprobePath)
    ? await inspectPairMaybe(currentPair)
    : null;
  const lkgInspected = lkgPair && isExecutable(lkgPair.ffmpegPath) && isExecutable(lkgPair.ffprobePath)
    ? await inspectPairMaybe(lkgPair)
    : null;

  const baselineValidation =
    currentInspected?.validation?.nvenc?.ok ? currentInspected.validation :
    lkgInspected?.validation?.nvenc?.ok ? lkgInspected.validation :
    currentInspected?.validation?.basic ? currentInspected.validation :
    lkgInspected?.validation?.basic ? lkgInspected.validation :
    null;

  const currentSource = String(currentPair?.source || "");
  const channelMatches = (meta?.ffmpeg?.requestedChannel || (currentSource === "btbn-master" ? "master" : "stable")) === ffmpegChannel;
  const currentStoredNvencWasGood = !!currentPair?.validation?.nvenc?.ok;
  const currentHasRuntimeRegression =
    currentStoredNvencWasGood && !currentInspected?.validation?.nvenc?.ok;
  const currentHasApiMismatch = isNvencApiCompatibilityFailure(
    `${currentInspected?.validation?.nvenc?.detail || ""}\n${currentInspected?.validation?.nvenc?.rawDetail || ""}`
  );

  // A stable build that already passed validation remains active until TTL.
  // We still run the tiny NVENC canary so a driver downgrade/runtime regression
  // can trigger rollback instead of silently switching the user's encoder.
  if (
    !force &&
    currentInspected?.validation?.basic &&
    channelMatches &&
    ["btbn-stable", "btbn-master", "btbn-compatible", "btbn-software"].includes(currentSource) &&
    isFresh(meta?.ffmpeg) &&
    isFresh(meta?.ffprobe) &&
    !currentHasRuntimeRegression &&
    (ffmpegChannel === "master" || !currentHasApiMismatch || currentSource === "btbn-software")
  ) {
    // Refresh the cached runtime result without extending checkedAt; otherwise
    // opening the app frequently would postpone the next update forever.
    if (meta?.ffmpeg) {
      meta.ffmpeg.validation = currentInspected.validation;
    }
    await pruneFfmpegCache(meta);
    return {
      ffmpegPath: currentPair.ffmpegPath,
      ffprobePath: currentPair.ffprobePath,
      source: currentSource,
      validation: currentInspected.validation
    };
  }

  // If the latest candidate was rejected recently, keep the known-good fallback
  // without downloading the same large archive on every application start.
  if (
    !force &&
    channelMatches &&
    currentInspected?.validation?.basic &&
    (currentInspected.validation.nvenc.ok || currentSource === "btbn-software") &&
    meta?.ffmpegRejected?.checkedAt &&
    (Date.now() - Number(meta.ffmpegRejected.checkedAt)) < WEB_TTL_MS
  ) {
    await pruneFfmpegCache(meta);
    return {
      ffmpegPath: currentPair.ffmpegPath,
      ffprobePath: currentPair.ffprobePath,
      source: currentSource || "fallback",
      validation: currentInspected.validation,
      rejectedCandidate: meta.ffmpegRejected
    };
  }

  const release = await fetchLatestRelease("BtbN/FFmpeg-Builds");
  const asset = resolvePreferredFfmpegAsset(release, ffmpegChannel);
  if (!asset?.browser_download_url) {
    throw new Error(
      ffmpegChannel === "master"
        ? "FFmpeg master release asset was not found"
        : "FFmpeg stable/release-branch asset was not found"
    );
  }

  const assetName = String(asset.name || "");
  const branchName = assetName.match(/^ffmpeg-(n[0-9.]+|master)-latest-/i)?.[1] || ffmpegChannel;
  const releaseStamp = release?.published_at || asset?.updated_at || release?.tag_name || Date.now();
  const versionTag = sanitizeTag(`${branchName}-${releaseStamp}`);
  const candidatePaths = fixedFfmpegPair("candidate");
  const ffmpegFinalPath = candidatePaths.ffmpegPath;
  const ffprobeFinalPath = candidatePaths.ffprobePath;

  let candidatePair = {
    ffmpegPath: ffmpegFinalPath,
    ffprobePath: ffprobeFinalPath,
    tag: versionTag,
    source: ffmpegChannel === "master" ? "btbn-master" : "btbn-stable",
    assetName
  };

  // A staging slot is not tied to the selected release/channel. Never reuse
  // leftovers from an interrupted update as if they were the new download.
  let candidateValidation = null;
  await fs.promises.rm(ffmpegFinalPath, { force: true }).catch(() => {});
  await fs.promises.rm(ffprobeFinalPath, { force: true }).catch(() => {});

  const archivePath = path.join(
    WEB_CACHE_DIR,
    `ffmpeg-candidate-${versionTag}${archiveSuffixFromName(asset.name)}`
  );
  const tmpArchivePath = `${archivePath}.download`;
  const extractDir = path.join(
    WEB_CACHE_DIR,
    `ffmpeg-candidate-extract-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  let softwareBackupDir = null;

  try {
    if (!candidateValidation) {
      await fs.promises.rm(tmpArchivePath, { force: true }).catch(() => {});
      await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});

      startDynamicBinaryTask(
        "ffmpeg",
        "downloading",
        ffmpegChannel === "master"
          ? "Downloading ffmpeg master candidate"
          : "Downloading ffmpeg stable candidate"
      );
      await downloadToFile(asset.browser_download_url, tmpArchivePath, HTTP_HEADERS, asset.digest);
      await fs.promises.rename(tmpArchivePath, archivePath);
      await fs.promises.mkdir(extractDir, { recursive: true });
      await extractArchive(archivePath, extractDir);

      const extractedFfmpeg = await findFileRecursive(extractDir, pickExeName("ffmpeg"));
      const extractedFfprobe = await findFileRecursive(extractDir, pickExeName("ffprobe"));
      await copyExecutable(extractedFfmpeg, ffmpegFinalPath);
      await copyExecutable(extractedFfprobe, ffprobeFinalPath);
      updateCurrentBinaryTask({}, "verifying");
      candidateValidation = await inspectFfmpegPair(ffmpegFinalPath, ffprobeFinalPath, assetName);
    }

    // Master is an explicit development opt-in: lack of NVENC must not force
    // an older stable build. Its basic software conversion must still work.
    const decision = ffmpegChannel === "master"
      ? { ok: candidateValidation.basic, reason: candidateValidation.basicError || "basic FFmpeg validation failed" }
      : validationAllowsActivation(candidateValidation, baselineValidation);
    if (!decision.ok) {
      console.warn(`[binaries] FFmpeg candidate rejected: ${decision.reason}`);
      meta.ffmpegRejected = {
        tag: versionTag,
        assetName,
        channel: ffmpegChannel,
        reason: decision.reason,
        validation: candidateValidation,
        checkedAt: Date.now()
      };

      // Keep the verified software-capable latest pair before trying other
      // candidates in the shared staging slot. An absent/broken NVENC runtime
      // must never leave a fresh installation without FFmpeg and FFprobe.
      const softwareValidation = candidateValidation;
      let softwarePair = null;
      if (candidateValidation.basic) {
        softwareBackupDir = await fs.promises.mkdtemp(path.join(WEB_CACHE_DIR, "ffmpeg-software-extract-"));
        softwarePair = {
          ...candidatePair,
          ffmpegPath: path.join(softwareBackupDir, pickExeName("ffmpeg")),
          ffprobePath: path.join(softwareBackupDir, pickExeName("ffprobe")),
          source: "btbn-software"
        };
        await copyExecutable(ffmpegFinalPath, softwarePair.ffmpegPath);
        await copyExecutable(ffprobeFinalPath, softwarePair.ffprobePath);
      }

      // Candidate binaries live in a dedicated fixed slot, so rejecting them
      // can never delete the active or last-known-good pair.
      await fs.promises.rm(ffmpegFinalPath, { force: true }).catch(() => {});
      await fs.promises.rm(ffprobeFinalPath, { force: true }).catch(() => {});

      // Prefer the current working pair, then the saved LKG, then an allowed
      // local pair. Packaged desktops never consider the system PATH here.
      let fallback = null;
      if (currentInspected?.validation?.basic && currentInspected?.validation?.nvenc?.ok) {
        fallback = currentInspected;
      } else if (lkgInspected?.validation?.basic && lkgInspected?.validation?.nvenc?.ok) {
        fallback = lkgInspected;
      } else {
        fallback = await findCompatibleLocalFfmpegPair([
          currentPair?.ffmpegPath,
          lkgPair?.ffmpegPath,
          ffmpegFinalPath
        ]);
      }

      if (fallback) {
        setActiveFfmpegMetadata(meta, fallback, fallback.validation, {
          channel: "fallback", requestedChannel: ffmpegChannel
        });
        await persistLastKnownGoodPair(meta, fallback, fallback.validation);
        await pruneFfmpegCache(meta);
        return {
          ffmpegPath: fallback.ffmpegPath,
          ffprobePath: fallback.ffprobePath,
          source: fallback.source || "fallback",
          validation: fallback.validation,
          rejectedCandidate: meta.ffmpegRejected
        };
      }

      // Only stable searches lower SDK tiers; master keeps the requested
      // development channel even when hardware encoding is unavailable.
      try {
        if (ffmpegChannel === "master") throw new Error(decision.reason);
        const compatible = await downloadNvencCompatibleArchive(release, asset, softwareValidation?.nvenc?.availableApi);
        candidatePair = compatible;
        candidateValidation = compatible.validation;
      } catch (error) {
        if (!softwarePair) throw error;
        console.warn(`[binaries] NVENC unavailable; retaining software-capable FFmpeg / FFprobe: ${error.message}`);
        candidatePair = softwarePair;
        candidateValidation = softwareValidation;
      }
    }

    // Preserve the previous good active pair before promoting the candidate.
    if (
      currentInspected?.validation?.basic &&
      pairPathsDiffer(currentInspected, candidatePair) &&
      !isNvencApiCompatibilityFailure(
        `${currentInspected.validation?.nvenc?.detail || ""}\n${currentInspected.validation?.nvenc?.rawDetail || ""}`
      )
    ) {
      await persistLastKnownGoodPair(meta, currentInspected, currentInspected.validation);
    } else if (lkgInspected?.validation?.basic) {
      await persistLastKnownGoodPair(meta, lkgInspected, lkgInspected.validation);
    }

    const activePaths = fixedFfmpegPair("active");
    await copyExecutable(candidatePair.ffmpegPath, activePaths.ffmpegPath);
    await copyExecutable(candidatePair.ffprobePath, activePaths.ffprobePath);
    const activeCandidate = { ...candidatePair, ...activePaths };

    setActiveFfmpegMetadata(meta, activeCandidate, candidateValidation, {
      channel: candidatePair.source === "btbn-compatible" ? "compatibility" : ffmpegChannel,
      requestedChannel: ffmpegChannel
    });

    // On the first successful managed install the promoted active pair itself
    // becomes the initial rollback checkpoint.
    if (!allowedDesktopFfmpegPair(lastKnownGoodPairFromMeta(meta))) {
      await persistLastKnownGoodPair(meta, activeCandidate, candidateValidation);
    }

    await fs.promises.rm(candidatePair.ffmpegPath, { force: true }).catch(() => {});
    await fs.promises.rm(candidatePair.ffprobePath, { force: true }).catch(() => {});
    if (!["btbn-compatible", "btbn-software"].includes(candidatePair.source)) delete meta.ffmpegRejected;
    await pruneFfmpegCache(meta);

    return {
      ffmpegPath: activePaths.ffmpegPath,
      ffprobePath: activePaths.ffprobePath,
      source: candidatePair.source,
      validation: candidateValidation,
      rejectedCandidate: ["btbn-compatible", "btbn-software"].includes(candidatePair.source) ? meta.ffmpegRejected : undefined
    };
  } finally {
    await fs.promises.rm(tmpArchivePath, { force: true }).catch(() => {});
    await fs.promises.rm(archivePath, { force: true }).catch(() => {});
    await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    if (softwareBackupDir) await fs.promises.rm(softwareBackupDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Ensures latest mkvmerge binary from the official MKVToolNix downloads.
async function ensureLatestMkvmerge(meta, options = {}) {
  const force = !!options.force;
  const current = meta?.mkvmerge;
  const usesManagedLinuxWrapper =
    process.platform === "linux" &&
    path.basename(String(current?.path || "")) === "mkvmerge";
  const hasBacking = usesManagedLinuxWrapper
    ? !!current?.backingPath && fs.existsSync(current.backingPath)
    : (!current?.backingPath || fs.existsSync(current.backingPath));
  const hasHelper = usesManagedLinuxWrapper
    ? !!current?.helperPath && fs.existsSync(current.helperPath)
    : (!current?.helperPath || fs.existsSync(current.helperPath));
  const usesManagedWindowsPaths =
    process.platform !== "win32" ||
    (path.resolve(String(current?.path || "")) === path.resolve(path.join(WEB_CACHE_DIR, "mkvmerge.exe")) &&
      path.resolve(String(current?.helperPath || "")) === path.resolve(path.join(WEB_CACHE_DIR, "mkvpropedit.exe")));
  if (
    !force &&
    current?.path &&
    hasBacking &&
    hasHelper &&
    usesManagedWindowsPaths &&
    isExecutable(current.path) &&
    isFresh(current)
  ) {
    try {
      if (usesManagedLinuxWrapper) {
        await verifyVersionedBinary(current.path, "mkvmerge", ["--version"]);
        await verifyVersionedBinary(
          current.helperPath,
          "mkvpropedit",
          ["--version"]
        );
      } else {
        await verifyVersionedBinary(current.path, "mkvmerge", ["--version"]);
      }

      if (current.helperPath && !process.env.MKVPROPEDIT_BIN) {
        MKVPROPEDIT_BIN = current.helperPath;
      }
      await pruneVersionedFiles(
        "mkvmerge-",
        current.backingPath ? [current.backingPath] : current.path
      );
      return current.path;
    } catch {
    }
  }

  const version = await fetchLatestMkvToolNixVersion();
  const safeVersion = sanitizeTag(version);

  if (process.platform === "linux") {
    if (!["x64", "arm64"].includes(process.arch)) return null;

    const archLabel = process.arch === "arm64" ? "arm64" : "x86_64";
    const appImagePath = path.join(
      WEB_CACHE_DIR,
      `mkvmerge-${safeVersion}-${archLabel}.AppImage`
    );
    const wrapperPath = path.join(WEB_CACHE_DIR, "mkvmerge");
    const propeditWrapperPath = path.join(WEB_CACHE_DIR, "mkvpropedit");
    const url = `https://mkvtoolnix.download/appimage/MKVToolNix_GUI-${version}-${archLabel}.AppImage`;

    if (fs.existsSync(appImagePath)) {
      try {
        await writeMkvToolNixLinuxWrapper(wrapperPath, appImagePath, "mkvmerge");
        await writeMkvToolNixLinuxWrapper(
          propeditWrapperPath,
          appImagePath,
          "mkvpropedit"
        );
        await verifyVersionedBinary(wrapperPath, "mkvmerge", ["--version"]);
        await verifyVersionedBinary(
          propeditWrapperPath,
          "mkvpropedit",
          ["--version"]
        );
        setMetaEntry(meta, "mkvmerge", {
          tag: version,
          path: wrapperPath,
          backingPath: appImagePath,
          helperPath: propeditWrapperPath
        });
        if (!process.env.MKVPROPEDIT_BIN) {
          MKVPROPEDIT_BIN = propeditWrapperPath;
        }
        await pruneVersionedFiles("mkvmerge-", appImagePath);
        return wrapperPath;
      } catch {
        await fs.promises.rm(wrapperPath, { force: true }).catch(() => {});
        await fs.promises.rm(propeditWrapperPath, { force: true }).catch(() => {});
      }
    }

    const tmpAppImagePath = `${appImagePath}.download`;
    await fs.promises.rm(tmpAppImagePath, { force: true }).catch(() => {});

    try {
      startDynamicBinaryTask("mkvmerge", "downloading", "Downloading mkvmerge");
      await downloadToFile(url, tmpAppImagePath, HTTP_HEADERS, process.env.GHARMONIZE_MKVMERGE_SHA256);
      await fs.promises.rename(tmpAppImagePath, appImagePath);
      await fs.promises.chmod(appImagePath, 0o755).catch(() => {});
      updateCurrentBinaryTask({}, "verifying");
      await writeMkvToolNixLinuxWrapper(wrapperPath, appImagePath, "mkvmerge");
      await writeMkvToolNixLinuxWrapper(
        propeditWrapperPath,
        appImagePath,
        "mkvpropedit"
      );
      await verifyVersionedBinary(wrapperPath, "mkvmerge", ["--version"]);
      await verifyVersionedBinary(
        propeditWrapperPath,
        "mkvpropedit",
        ["--version"]
      );
      setMetaEntry(meta, "mkvmerge", {
        tag: version,
        path: wrapperPath,
        backingPath: appImagePath,
        helperPath: propeditWrapperPath
      });
      if (!process.env.MKVPROPEDIT_BIN) {
        MKVPROPEDIT_BIN = propeditWrapperPath;
      }
      await pruneVersionedFiles("mkvmerge-", appImagePath);
      return wrapperPath;
    } catch (err) {
      await fs.promises.rm(wrapperPath, { force: true }).catch(() => {});
      await fs.promises.rm(propeditWrapperPath, { force: true }).catch(() => {});
      await fs.promises.rm(appImagePath, { force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.promises.rm(tmpAppImagePath, { force: true }).catch(() => {});
    }
  }

  if (process.platform === "win32") {
	if (!["x64", "ia32"].includes(process.arch)) return null;

    const bitLabel =
      process.arch === "ia32"
        ? "32-bit"
        : "64-bit";

    const archivePath = path.join(WEB_CACHE_DIR, `mkvtoolnix-${safeVersion}.zip`);
    const tmpArchivePath = `${archivePath}.download`;
    const extractDir = path.join(WEB_CACHE_DIR, `mkvmerge-extract-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    // Keep executable paths independent from the remotely supplied release version.
    // The version is still used for the download URL/archive metadata, but managed
    // command paths are fixed names under Gharmonize's private binary cache.
    const finalPath = path.join(WEB_CACHE_DIR, "mkvmerge.exe");
    const helperPath = path.join(WEB_CACHE_DIR, "mkvpropedit.exe");
    const url = `https://mkvtoolnix.download/windows/releases/${version}/mkvtoolnix-${bitLabel}-${version}.zip`;

    if (isExecutable(finalPath) && isExecutable(helperPath)) {
      try {
        await verifyVersionedBinary(finalPath, "mkvmerge", ["--version"]);
        await verifyVersionedBinary(helperPath, "mkvpropedit", ["--version"]);
        setMetaEntry(meta, "mkvmerge", {
          tag: version,
          path: finalPath,
          helperPath
        });
        if (!process.env.MKVPROPEDIT_BIN) {
          MKVPROPEDIT_BIN = helperPath;
        }
        await pruneVersionedFiles("mkvmerge-", finalPath);
        await pruneVersionedFiles("mkvpropedit-", helperPath);
        return finalPath;
      } catch {
        await fs.promises.rm(finalPath, { force: true }).catch(() => {});
		await fs.promises.rm(helperPath, { force: true }).catch(() => {});
      }
    }

    await fs.promises.rm(tmpArchivePath, { force: true }).catch(() => {});
    await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});

    try {
      startDynamicBinaryTask("mkvmerge", "downloading", "Downloading mkvmerge");
	  console.log("[binaries] mkvmerge url:", url);
      await downloadToFile(url, tmpArchivePath, HTTP_HEADERS, process.env.GHARMONIZE_MKVMERGE_SHA256);
      await fs.promises.rename(tmpArchivePath, archivePath);
      await fs.promises.mkdir(extractDir, { recursive: true });
      await extractArchive(archivePath, extractDir);
	  console.log("[binaries] mkvmerge extracted to:", extractDir);
      const extractedMkvmerge = await findFirstFileRecursive(extractDir, ["mkvmerge.exe"]);
      const extractedMkvpropedit = await findFirstFileRecursive(extractDir, ["mkvpropedit.exe"]);

      await copyExecutable(extractedMkvmerge, finalPath);
      await copyExecutable(extractedMkvpropedit, helperPath);

      updateCurrentBinaryTask({}, "verifying");
      await verifyVersionedBinary(finalPath, "mkvmerge", ["--version"]);
      await verifyVersionedBinary(helperPath, "mkvpropedit", ["--version"]);

      setMetaEntry(meta, "mkvmerge", {
        tag: version,
        path: finalPath,
        helperPath
      });
      if (!process.env.MKVPROPEDIT_BIN) {
        MKVPROPEDIT_BIN = helperPath;
      }
      await pruneVersionedFiles("mkvmerge-", finalPath);
      await pruneVersionedFiles("mkvpropedit-", helperPath);
      return finalPath;
    } catch (err) {
      await fs.promises.rm(finalPath, { force: true }).catch(() => {});
	  await fs.promises.rm(helperPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.promises.rm(tmpArchivePath, { force: true }).catch(() => {});
      await fs.promises.rm(archivePath, { force: true }).catch(() => {});
      await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return null;
}

export let FFMPEG_BIN = resolveBin("FFMPEG_BIN", "ffmpeg");
export let FFPROBE_BIN = resolveBin("FFPROBE_BIN", "ffprobe");
export let MKVMERGE_BIN = resolveBin("MKVMERGE_BIN", "mkvmerge");
export let MKVPROPEDIT_BIN = resolveBin("MKVPROPEDIT_BIN", "mkvpropedit");
export let YTDLP_BIN = resolveBin("YTDLP_BIN", "yt-dlp");
export let DENO_BIN = resolveBin("DENO_BIN", "deno");

let initPromise = null;

// Starts every program of a tool once to see whether the installed copy works.
async function isInstalledToolUsable(toolKey) {
  try {
    for (const file of listToolFiles(toolKey)) {
      const located = locateBinary(file.path);
      if (!located) return false;
      await verifyVersionedBinary(located, file.name, [toolKey === "ffmpeg" ? "-version" : "--version"]);
    }
    return true;
  } catch {
    return false;
  }
}

// Ends a failed download: an installed copy (also one the user placed in the
// tools folder by hand) keeps working, otherwise the tool is reported missing.
async function settleFailedTool(toolKey, error, fallbackMessage) {
  const message = error?.message || fallbackMessage;
  const errorKind = classifyToolError(error);
  if (await isInstalledToolUsable(toolKey)) {
    finishDynamicBinaryTask(toolKey, "ready", `${fallbackMessage}; using the installed copy`, { updateError: message, errorKind });
  } else {
    finishDynamicBinaryTask(toolKey, "error", message, { errorKind, broken: true });
  }
}

// A path entered by the administrator is used as it is; it only has to exist.
function finishConfiguredTool(toolKey, message) {
  if (isToolPresent(toolKey)) finishDynamicBinaryTask(toolKey, "skipped", message);
  else finishDynamicBinaryTask(toolKey, "error", "The configured path was not found", { errorKind: "path" });
}

// Initializes web-first binary resolution for runtime tools. A plain call joins
// a run in progress; force downloads again, and rerun (after a path changed in
// Settings) waits for the current run and then checks once more.
export async function initializeDynamicBinaries(options = {}) {
  const force = !!options.force;

  if (initPromise && !force && !options.rerun) return initPromise;
  while (initPromise) await initPromise.catch(() => {});

  resetDynamicBinariesStatus(force);

  const run = runDynamicBinariesInit(force);
  initPromise = run;
  const release = () => {
    if (initPromise === run) initPromise = null;
    // Paths or versions may have changed: caches about the old ones are dropped.
    process.emit("gharmonize:binaries-updated");
  };
  run.then(release, release);
  return run;
}

async function runDynamicBinariesInit(force) {
  const result = {
    webEnabled: webBinariesEnabled(),
    forced: force,
    cacheDir: WEB_CACHE_DIR,
    ffmpegPath: FFMPEG_BIN,
    ffprobePath: FFPROBE_BIN,
    mkvmergePath: MKVMERGE_BIN,
    mkvpropeditPath: MKVPROPEDIT_BIN,
    ytdlpPath: YTDLP_BIN,
    denoPath: DENO_BIN,
    updated: false
  };

  try {
    // Re-resolve after dotenv and runtime env overrides.
    FFMPEG_BIN = resolveBin("FFMPEG_BIN", "ffmpeg");
    FFPROBE_BIN = resolveBin("FFPROBE_BIN", "ffprobe");
    MKVMERGE_BIN = resolveBin("MKVMERGE_BIN", "mkvmerge");
    MKVPROPEDIT_BIN = resolveBin("MKVPROPEDIT_BIN", "mkvpropedit");
    YTDLP_BIN = resolveBin("YTDLP_BIN", "yt-dlp");
    DENO_BIN = resolveBin("DENO_BIN", "deno");
    result.ffmpegPath = FFMPEG_BIN;
    result.ffprobePath = FFPROBE_BIN;
    result.mkvmergePath = MKVMERGE_BIN;
    result.mkvpropeditPath = MKVPROPEDIT_BIN;
    result.ytdlpPath = YTDLP_BIN;
    result.denoPath = DENO_BIN;
    toolsPresentAtStart = new Set(Object.keys(DYNAMIC_BINARY_TOOL_LABELS).filter(isToolPresent));

    if (!webBinariesEnabled()) {
      updateDynamicBinariesStatus({
        active: false,
        phase: "disabled",
        currentTool: null,
        currentToolLabel: "",
        completedAt: Date.now(),
        message: "Web-managed binaries are disabled"
      });
      return result;
    }

    await fs.promises.mkdir(WEB_CACHE_DIR, { recursive: true }).catch(() => {});
    const meta = readJsonFile(WEB_META_FILE, {});
    let shouldSaveMeta = false;

    const shouldOverride = (
      envVarName,
      currentPath = "",
      { preferNativeInDocker = false } = {}
    ) => {
      const explicitEnvPath = String(process.env[envVarName] || "").trim();
      if (explicitEnvPath) {
        return false;
      }
      if (envVarName === "FFPROBE_BIN" && findConfiguredCompanion(envVarName, "ffprobe")) return false;
      if (force) return true;
      if (
        preferNativeInDocker &&
        IS_DOCKER &&
        !webForceDockerOverride() &&
        isExecutable(currentPath)
      ) {
        return false;
      }
      return true;
    };

    if (
      shouldOverride("FFMPEG_BIN", FFMPEG_BIN) ||
      shouldOverride("FFPROBE_BIN", FFPROBE_BIN)
    ) {
      try {
        startDynamicBinaryTask(
          "ffmpeg",
          "checking",
          force ? "Refreshing ffmpeg / ffprobe" : "Checking ffmpeg / ffprobe"
        );
        const latestFfmpegTools = await ensureLatestFfmpegTools(meta, { force });
        if (latestFfmpegTools) {
          dynamicBinariesStatus.tools.ffmpeg = {
            ...dynamicBinariesStatus.tools.ffmpeg,
            channel: getFfmpegChannel(),
            sdkTier: latestFfmpegTools.validation?.sdkTier || null,
            nvencAvailable: !!latestFfmpegTools.validation?.nvenc?.ok,
            nvencDetail: latestFfmpegTools.validation?.nvenc?.detail || ""
          };
          if (shouldOverride("FFMPEG_BIN")) {
            FFMPEG_BIN = latestFfmpegTools.ffmpegPath;
            result.ffmpegPath = FFMPEG_BIN;
          }
          if (shouldOverride("FFPROBE_BIN")) {
            FFPROBE_BIN = latestFfmpegTools.ffprobePath;
            result.ffprobePath = FFPROBE_BIN;
          }
          shouldSaveMeta = true;
          if (!latestFfmpegTools.validation?.nvenc?.ok) {
            console.warn(`[binaries] FFmpeg / FFprobe ready; NVENC unavailable: ${latestFfmpegTools.validation?.nvenc?.detail || "encoder not available"}`);
            finishDynamicBinaryTask("ffmpeg", "ready", `${getFfmpegChannel()} FFmpeg / FFprobe ready; NVENC unavailable, software conversion available`);
          } else if (latestFfmpegTools.rejectedCandidate) {
            const rollbackSource = String(latestFfmpegTools.source || "fallback");
            console.warn(
              `[binaries] FFmpeg candidate rejected; keeping ${rollbackSource}: ` +
              `${latestFfmpegTools.rejectedCandidate.reason || "runtime validation failed"}`
            );
            finishDynamicBinaryTask(
              "ffmpeg",
              "ready",
              `FFmpeg candidate rejected; using ${rollbackSource}`
            );
          } else {
            finishDynamicBinaryTask(
              "ffmpeg",
              "ready",
              latestFfmpegTools.source === "btbn-master"
                ? "ffmpeg / ffprobe master ready"
                : "ffmpeg / ffprobe stable ready"
            );
          }
        } else {
          finishDynamicBinaryTask("ffmpeg", "skipped", "Using existing ffmpeg / ffprobe");
        }
      } catch (err) {
        if (meta.ffmpegRejected) shouldSaveMeta = true;
        // Network/archive failure must not invalidate an already installed
        // software-capable pair (NVENC is optional, FFmpeg is not).
        let cached = await inspectPairMaybe(allowedDesktopFfmpegPair(activeFfmpegPairFromMeta(meta)));
        if (!cached?.validation?.basic) cached = await inspectPairMaybe(allowedDesktopFfmpegPair(lastKnownGoodPairFromMeta(meta)));
        if (cached?.validation?.basic) {
          if (shouldOverride("FFMPEG_BIN")) result.ffmpegPath = FFMPEG_BIN = cached.ffmpegPath;
          if (shouldOverride("FFPROBE_BIN")) result.ffprobePath = FFPROBE_BIN = cached.ffprobePath;
          finishDynamicBinaryTask("ffmpeg", "ready", "FFmpeg refresh unavailable; using verified cached FFmpeg / FFprobe");
        } else {
          await settleFailedTool("ffmpeg", err, "ffmpeg / ffprobe refresh failed");
        }
        console.warn(isPackagedElectron
          ? "[binaries] Managed ffmpeg/ffprobe initialization failed (system fallback disabled):"
          : "[binaries] ffmpeg/ffprobe web latest unavailable, fallback active:", err.message);
      }
    } else {
      finishConfiguredTool("ffmpeg", "Using configured ffmpeg / ffprobe path");
    }

    if (
      shouldOverride("MKVMERGE_BIN", MKVMERGE_BIN, { preferNativeInDocker: true })
    ) {
      try {
        startDynamicBinaryTask(
          "mkvmerge",
          "checking",
          force ? "Refreshing mkvmerge" : "Checking mkvmerge"
        );
        const latestMkvmerge = await ensureLatestMkvmerge(meta, { force });
        if (latestMkvmerge) {
          MKVMERGE_BIN = latestMkvmerge;
          if (!process.env.MKVPROPEDIT_BIN && meta?.mkvmerge?.helperPath) {
            MKVPROPEDIT_BIN = meta.mkvmerge.helperPath;
          }
          result.mkvmergePath = MKVMERGE_BIN;
          result.mkvpropeditPath = MKVPROPEDIT_BIN;
          shouldSaveMeta = true;
          finishDynamicBinaryTask("mkvmerge", "ready", "mkvmerge ready");
        } else {
          finishDynamicBinaryTask("mkvmerge", "skipped", "Using existing mkvmerge");
        }
      } catch (err) {
        await settleFailedTool("mkvmerge", err, "mkvmerge refresh failed");
        console.warn("[binaries] mkvmerge web latest unavailable, fallback active:", err.message);
      }
    } else {
      finishConfiguredTool("mkvmerge", "Using configured mkvmerge path");
    }

    if (shouldOverride("YTDLP_BIN", YTDLP_BIN)) {
      try {
        startDynamicBinaryTask(
          "ytdlp",
          "checking",
          force ? "Refreshing yt-dlp" : "Checking yt-dlp"
        );
        const latestYtDlp = await ensureLatestYtDlp(meta, { force });
        if (latestYtDlp) {
          YTDLP_BIN = latestYtDlp;
          result.ytdlpPath = YTDLP_BIN;
          shouldSaveMeta = true;
          finishDynamicBinaryTask("ytdlp", "ready", "yt-dlp ready");
        } else {
          finishDynamicBinaryTask("ytdlp", "skipped", "Using existing yt-dlp");
        }
      } catch (err) {
        await settleFailedTool("ytdlp", err, "yt-dlp refresh failed");
        console.warn("[binaries] yt-dlp web latest unavailable, fallback active:", err.message);
      }
    } else {
      finishConfiguredTool("ytdlp", "Using configured yt-dlp path");
    }

    if (shouldOverride("DENO_BIN", DENO_BIN)) {
      try {
        startDynamicBinaryTask(
          "deno",
          "checking",
          force ? "Refreshing deno" : "Checking deno"
        );
        const latestDeno = await ensureLatestDeno(meta, { force });
        if (latestDeno) {
          DENO_BIN = latestDeno;
          result.denoPath = DENO_BIN;
          shouldSaveMeta = true;
          finishDynamicBinaryTask("deno", "ready", "deno ready");
        } else {
          finishDynamicBinaryTask("deno", "skipped", "Using existing deno");
        }
      } catch (err) {
        await settleFailedTool("deno", err, "deno refresh failed");
        console.warn("[binaries] deno web latest unavailable, fallback active:", err.message);
      }
    } else {
      finishConfiguredTool("deno", "Using configured deno path");
    }

    if (shouldSaveMeta) {
      await writeJsonFile(WEB_META_FILE, meta).catch(() => {});
    }
    result.updated = shouldSaveMeta;
    const hasErrors = Object.values(dynamicBinariesStatus.tools || {}).some(
      (toolState) => toolState?.status === "error"
    );
    updateDynamicBinariesStatus({
      active: false,
      phase: hasErrors ? "ready_with_errors" : "ready",
      currentTool: null,
      currentToolLabel: "",
      completedAt: Date.now(),
      message: hasErrors
        ? "Runtime binaries refreshed with warnings"
        : "Runtime binaries ready"
    });
    return result;
  } catch (err) {
    updateDynamicBinariesStatus({
      active: false,
      phase: "error",
      currentTool: null,
      currentToolLabel: "",
      completedAt: Date.now(),
      message: err.message || "Runtime binary init failed"
    });
    console.warn("[binaries] dynamic binary init failed, fallback active:", err.message);
    return result;
  }
}

// Handles debug binaries in core application logic.
export function debugBinaries() {
  console.log("[binaries] isElectron:", isElectron);
  console.log("[binaries] isPackagedElectron:", isPackagedElectron);
  console.log("[binaries] IS_DOCKER:", IS_DOCKER);
  console.log("[binaries] PACKAGED_BIN_DIR:", PACKAGED_BIN_DIR);
  console.log("[binaries] DEV_BIN_DIR:", DEV_BIN_DIR);
  console.log("[binaries] WEB_CACHE_DIR:", WEB_CACHE_DIR);
  console.log("[binaries] webBinariesEnabled:", webBinariesEnabled());
  console.log("[binaries] webForceDockerOverride:", webForceDockerOverride());
  console.log("[binaries] FFMPEG_BIN:", FFMPEG_BIN);
  console.log("[binaries] FFPROBE_BIN:", FFPROBE_BIN);
  console.log("[binaries] MKVMERGE_BIN:", MKVMERGE_BIN);
  console.log("[binaries] MKVPROPEDIT_BIN:", MKVPROPEDIT_BIN);
  console.log("[binaries] YTDLP_BIN:", YTDLP_BIN);
  console.log("[binaries] DENO_BIN:", DENO_BIN);
}
