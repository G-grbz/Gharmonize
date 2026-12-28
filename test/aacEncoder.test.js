import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { aacCoderArgs } from '../modules/aacEncoder.js';
import { TRANSCODE_FORMATS } from '../modules/player/stream.js';

test('only the AAC encoder gets an explicit coder, optionally for one stream', () => {
  assert.deepEqual(aacCoderArgs('aac'), ['-aac_coder', 'twoloop']);
  assert.deepEqual(aacCoderArgs('AAC', 'a:1'), ['-aac_coder:a:1', 'twoloop']);
  for (const other of ['ac3', 'eac3', 'copy', 'libmp3lame', '', null, undefined]) assert.deepEqual(aacCoderArgs(other), []);
});

test('player AAC streaming finishes on input that hangs the FFmpeg 9.1 default coder', t => {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
  catch { t.skip('ffmpeg is required'); return; }
  const encoded = execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi',
    '-i', 'sine=frequency=880:sample_rate=48000:duration=4,adelay=240',
    ...TRANSCODE_FORMATS.aac.args(192), 'pipe:1'],
  // A looping encoder ignores SIGTERM.
  { timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 5_000_000 });
  assert.ok(encoded.length > 10_000);
});
