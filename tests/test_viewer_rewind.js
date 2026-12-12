const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

test('rapid rewind taps use the pending target until another seek or a pause', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/wanyard/static/video2.js'), 'utf8');
  const handler = source.slice(source.indexOf('let lastRewind ='), source.indexOf('el.loop.addEventListener("click"'));
  const requests = [];
  let now = 0, tap;
  const context = {
    el: {rewind: {addEventListener: (_, fn) => { tap = fn; }}},
    st: {source: 'garden'}, absoluteSeekSeq: 0,
    performance: {now: () => now},
    liveTail: {active: true, srcId: 'garden'},
    liveTailCurrentTs: () => 1000,
    stopLiveTail: () => { context.liveTail.active = false; context.liveTail.srcId = null; },
    player: {reliableTs: null, currentSeg: null},
    seekToTimestamp: (src, ts, opts) => {
      context.absoluteSeekSeq++;
      requests.push([src, ts, opts.direction]);
    },
  };
  vm.runInNewContext(handler, context);
  for (now of [0, 110, 230]) tap();
  assert.deepEqual(requests, [990, 980, 970].map(ts => ['garden', ts, 'backward']));
  context.absoluteSeekSeq++;
  context.player.currentSeg = {source_id: 'garden'};
  context.player.reliableTs = 600;
  tap();
  assert.equal(requests.at(-1)[1], 590);
  now += 1500;
  context.player.reliableTs = 594;
  tap();
  assert.equal(requests.at(-1)[1], 584);
});
