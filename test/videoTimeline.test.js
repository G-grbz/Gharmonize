import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { safeFrameRate, videoTimelineFilters } from '../modules/videoTimeline.js';

test('timeline frame rates retain rational NTSC rates and reject untrusted expressions or invalid rates', () => {
  for (const rate of ['25', '24', '30000/1001', '24000/1001', '29.97']) assert.equal(safeFrameRate(rate), rate);
  for (const rate of [null, 'source', '0/0', '25/0', '-25', '999', '25,scale=1:1', Infinity]) assert.equal(safeFrameRate(rate), null);
});

test('video re-encoding materializes timing at the source or explicitly selected frame rate', () => {
  const settings = { isVideo: true, videoTranscoded: true, sourceFps: '25/1', audioCodec: 'ac3' };
  assert.deepEqual(videoTimelineFilters(settings), {
    video: 'fps=fps=25/1:start_time=0', audio: 'aresample=async=1:min_hard_comp=0.01:first_pts=0'
  });
  assert.equal(videoTimelineFilters({ ...settings, targetFps: 24 }).video, 'fps=fps=24:start_time=0');
  assert.equal(videoTimelineFilters({ ...settings, sourceFps: '24000/1001' }).video, 'fps=fps=24000/1001:start_time=0');
});

test('copy modes, unknown video rates and audio-only conversion do not independently zero stream starts', () => {
  const settings = { isVideo: true, videoTranscoded: true, sourceFps: '25/1', audioCodec: 'ac3' };
  assert.deepEqual(videoTimelineFilters({ ...settings, videoTranscoded: false, audioCodec: 'copy' }), { video: null, audio: null });
  assert.equal(videoTimelineFilters({ ...settings, videoTranscoded: false }).audio, 'aresample=async=1:min_hard_comp=0.01');
  assert.equal(videoTimelineFilters({ ...settings, sourceFps: '0/0' }).audio, 'aresample=async=1:min_hard_comp=0.01');
  assert.equal(videoTimelineFilters({ ...settings, audioCodec: 'copy' }).audio, null);
  assert.deepEqual(videoTimelineFilters({ ...settings, isVideo: false }), { video: null, audio: null });
});

// Runs a script and, whatever ends it (timeout, Ctrl+C), also ends the ffmpeg
// it started: an encoder caught in an endless loop ignores SIGTERM and would
// otherwise keep a CPU core busy long after the test.
function runTree(args, { timeout, env }) {
  const windows = process.platform === 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const killTree = () => {
      if (!child.pid) return;
      try {
        if (windows) execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    const interrupted = signal => { killTree(); process.removeListener(signal, interrupted); process.kill(process.pid, signal); };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, interrupted);
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeout);
    const finish = () => {
      clearTimeout(timer);
      for (const signal of signals) process.removeListener(signal, interrupted);
    };
    child.once('error', error => { finish(); reject(error); });
    // Anything it left behind would also keep its output pipes open.
    child.once('exit', () => { if (!windows) killTree(); });
    child.once('close', (code, signal) => {
      finish();
      if (code === 0) return resolve(stdout);
      reject(new Error(`${timedOut ? `Timed out after ${timeout / 1000} s` : `Exited with ${signal || code}`}\n${stdout}\n${stderr}`));
    });
  });
}

test('real conversion and plain MKVToolNix extraction/remux preserve a regular timeline without timing sidecars', async t => {
  for (const bin of ['ffmpeg', 'ffprobe', 'mkvmerge', 'mkvextract']) {
    try { execFileSync(bin, [bin.startsWith('mkv') ? '--version' : '-version'], { stdio: 'ignore' }); }
    catch { t.skip(`${bin} is required`); return; }
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gharmonize-timeline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stdout = await runTree([
    fileURLToPath(new URL('./fixtures/videoTimeline.mjs', import.meta.url)), root
  ], {
    timeout: 90_000,
    // The app's own watchdog reports a stuck ffmpeg well before the timeout.
    env: { FFMPEG_STALL_TIMEOUT_MS: '30000', ...process.env, DATA_DIR: root, ENV_USER_PATH: path.join(root, '.env') }
  });
  assert.match(stdout, /VIDEO_TIMELINE_OK/);
});
