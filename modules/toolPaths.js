// Tool paths entered in Settings, for computers where Gharmonize cannot
// download FFmpeg, MKVToolNix, yt-dlp and Deno by itself.
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { execFileSafe, normalizeTrustedExecutableSetting } from './safeProcess.js'

const execFileAsync = promisify(execFileSafe)
// The first start can be slow: antivirus scans it, yt-dlp unpacks itself.
const TOOL_START_LIMIT_MS = 60_000

export const TOOL_PATH_SETTINGS = Object.freeze({
  YTDLP_BIN: 'yt-dlp',
  FFMPEG_BIN: 'ffmpeg',
  MKVMERGE_BIN: 'mkvmerge',
  DENO_BIN: 'deno'
})

export class ToolPathError extends Error {
  constructor(code, tool, message) {
    super(message)
    this.name = 'ToolPathError'
    this.code = code
    this.tool = tool
  }
}

function isFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

// Accepts the program itself or the folder it is in, also with the quotes that
// "Copy as path" adds on Windows. Empty means: use the managed copy.
export function resolveToolPathSetting(value, tool, { platform = process.platform } = {}) {
  const text = String(value ?? '').trim().replace(/^(["'])(.*)\1$/, '$2').trim()
  if (!text) return ''
  const exeName = platform === 'win32' ? `${tool}.exe` : tool
  let target = text
  if (path.isAbsolute(text) && isDirectory(text)) {
    target = [path.join(text, exeName), path.join(text, 'bin', exeName)].find(isFile)
    if (!target) throw new ToolPathError('TOOL_PATH_NOT_FOUND', tool, `${exeName} was not found in ${text}`)
  }
  let trusted
  try {
    trusted = normalizeTrustedExecutableSetting(target, tool)
  } catch (error) {
    throw new ToolPathError('TOOL_PATH_INVALID', tool, error.message)
  }
  // Forward slashes work everywhere on Windows and survive the .env file, where
  // a quoted "C:\new folder" would be read back with a line break in it.
  return platform === 'win32' && /[\\/]/.test(trusted) ? path.normalize(trusted).replace(/\\/g, '/') : trusted
}

// Starts the program once, so a wrong path is reported while saving and not
// by the next download.
export async function assertToolStarts(file, tool) {
  if (path.basename(file) !== file && !isFile(file)) {
    throw new ToolPathError('TOOL_PATH_NOT_FOUND', tool, `File not found: ${file}`)
  }
  try {
    const { stdout, stderr } = await execFileAsync(file, [tool === 'ffmpeg' ? '-version' : '--version'], {
      timeout: TOOL_START_LIMIT_MS,
      windowsHide: true
    })
    const output = `${stdout || ''}\n${stderr || ''}`
    const expected = tool === 'yt-dlp' ? /^\d{4}\.\d{2}\.\d{2}/m : new RegExp(`^${tool}\\b`, 'im')
    if (!expected.test(output)) throw new Error('unexpected version output')
  } catch (error) {
    throw new ToolPathError('TOOL_PATH_NOT_WORKING', tool, `${tool} could not be started: ${error?.message || error}`)
  }
}
