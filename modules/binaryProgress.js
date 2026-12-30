// Helpers for the tool setup window: download speed and readable error kinds.
// Kept free of side effects so they can be tested on their own.

// Speed of a running download, smoothed so the shown number stays readable.
// add() returns true when a new value is due.
export function createSpeedMeter({ intervalMs = 400, smoothing = 0.4, now = Date.now } = {}) {
  let bytes = 0;
  let speed = 0;
  let markBytes = 0;
  let markAt = now();

  return {
    add(count) {
      bytes += count;
      const at = now();
      const elapsed = at - markAt;
      if (elapsed < intervalMs) return false;
      const current = ((bytes - markBytes) * 1000) / elapsed;
      speed = speed ? speed * (1 - smoothing) + current * smoothing : current;
      markBytes = bytes;
      markAt = at;
      return true;
    },
    get bytes() { return bytes; },
    get speed() { return Math.round(speed); }
  };
}

const NETWORK_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENETUNREACH", "ENETDOWN",
  "EHOSTUNREACH", "EPIPE", "ETIMEDOUT", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"
]);

// Groups a failure for the interface: 'network' | 'space' | 'blocked' |
// 'corrupt' | 'other'. The original message is still shown as a detail.
export function classifyToolError(error) {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth += 1) {
    const code = String(current.code || "");
    const message = String(current.message || current);
    if (code === "ENOSPC" || /no space left|not enough space/i.test(message)) return "space";
    if (/SHA-256 mismatch|version mismatch/i.test(message)) return "corrupt";
    // A program that starts too slowly also ends with ETIMEDOUT.
    if (/timed out after \d+ms/.test(message)) return "blocked";
    if (["EPERM", "EACCES", "EBUSY"].includes(code)) return "blocked";
    if (NETWORK_CODES.has(code) || current.httpStatus) return "network";
    if (current.name === "AbortError" || /fetch failed|terminated|download stalled|(?:API|feed) failed/i.test(message)) return "network";
  }
  return "other";
}

// A broken connection or a busy server is worth another try; a missing file,
// a refused request or a full disk is not.
export function isRetryableDownloadError(error) {
  const status = Number(error?.httpStatus || 0);
  if (status) return status >= 500 || status === 408 || status === 429;
  return classifyToolError(error) === "network";
}
