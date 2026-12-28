import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function loadFormatter() {
  const source = fs.readFileSync(new URL('../public/ui/YTLiveMusicApp.js', import.meta.url), 'utf8');
  const start = source.indexOf('  formatResultDuration(items = []) {');
  const end = source.indexOf('\n  getSelectedFormat()', start);
  assert.ok(start > 0 && end > start, 'formatResultDuration was not found');
  const body = source.slice(start, end).trim().replace(/^formatResultDuration/, 'function formatResultDuration');
  const fn = new Function(`return ${body};`)();
  return (seconds) => fn.call({ tt: (_key, fallback) => fallback }, [{ duration: seconds }]);
}

test('Result duration never shows 60 minutes', () => {
  const format = loadFormatter();
  assert.equal(format(7199), '2s 00dk');
  assert.equal(format(3570), '1s 00dk');
  assert.equal(format(3599), '1s 00dk');
});

test('Result duration keeps neighbouring values unchanged', () => {
  const format = loadFormatter();
  assert.equal(format(7169), '1s 59dk');
  assert.equal(format(7170), '2s 00dk');
  assert.equal(format(3569), '59dk');
  assert.equal(format(20), '1dk');
  assert.equal(format(3600), '1s 00dk');
});
