// FFmpeg 9.1 made "nmr" the default coder of its AAC encoder, and that coder
// can loop forever (e.g. silence followed by a tone, mono at 192k): the job
// never ends and keeps a CPU core busy. "twoloop" encodes the same input fine.
//
// Returns the arguments to put next to an encoder selection; empty for every
// other encoder. streamSpec ("a:0") limits it to one output stream.
export function aacCoderArgs(encoder, streamSpec = '') {
  if (String(encoder || '').trim().toLowerCase() !== 'aac') return [];
  return [streamSpec ? `-aac_coder:${streamSpec}` : '-aac_coder', 'twoloop'];
}
