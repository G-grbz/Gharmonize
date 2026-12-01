const assert = require('node:assert/strict');
const { Minimatch } = require('minimatch');

// A separate process bounds both time and memory if a dependency regresses.
// On 10.2.6 even eight segments expand to 256 entries despite a cap of eight.
// Do not run the larger sample against an unpatched matcher in this process.
function boundedExpansion(segmentCount, limit) {
  const pattern = Array(segmentCount).fill('**/../a/b').join('/');
  let matcher;
  try {
    matcher = new Minimatch(pattern, { optimizationLevel: 2, braceExpandMax: limit });
  } catch (error) {
    assert.ok(error instanceof RangeError);
    assert.match(error.message, /^optimizationLevel 2: too many patterns/);
    return null;
  }
  assert.ok(matcher.set.length <= limit, `Unexpected amplification: ${matcher.set.length}`);
  return matcher.set.length;
}

const small = boundedExpansion(8, 8);
const large = boundedExpansion(30, 64);
const ordinary = new Minimatch('**/../a/b/**/../c/d', { optimizationLevel: 2 });
assert.equal(ordinary.match('../a/b/../c/d'), true);
assert.equal(ordinary.match('x/a/b/y/c/d'), true);
console.log(JSON.stringify({ small, large, node: process.version }));
