// Use animation-frame time, independent of slow motion and hit stop.
// Keep full detail on a 60 Hz panel delivering every refresh. A sequence
// of faster frames identifies displays that can present at 120 Hz.
const InkFramePacing = (() => {
  const refresh = 1000 / 120;
  function create(levels = [1296000, 991440, 756000, 576000]) {
    const pixels = Array.from(levels);
    if (!pixels.length || pixels.some((n, i) => !Number.isSafeInteger(n) || n < 1 || (i > 0 && n >= pixels[i - 1])))
      throw new RangeError('Pixel budgets must be positive integers, highest first');
    let level = 0,
      last = null,
      warm = 860,
      elapsed = 0,
      frames = 0,
      late = 0,
      steady = 0;
    let missed = 0,
      drift = 0;
    let fast = 0,
      fastSince = -Infinity,
      high = false,
      lastFast = -Infinity;
    let retry = 0,
      lastRaise = -Infinity;
    function restart() {
      elapsed = frames = late = missed = drift = 0;
    }
    function sample(now, playing) {
      const dt = last === null ? 0 : now - last;
      last = playing ? now : null;
      if (!playing || dt <= 0 || dt > 200) {
        restart();
        steady = fast = 0;
        return;
      }
      // A busy scene can alternate single and double refreshes on a
      // 120 Hz display. Count fast intervals in a short window so the
      // doubles don't cancel out the singles. Ignore isolated catch-ups.
      if (dt < refresh + 0.31) {
        lastFast = now;
        if (!high) {
          if (now - fastSince > 440) {
            fastSince = now;
            fast = 0;
          }
          if (++fast >= 9) {
            high = true;
            restart();
          }
        }
      } else if (!high && dt < 1.5 * refresh) {
        // Jitter around e.g. 100 Hz can straddle the 120 Hz threshold
        // without ever waiting for two refreshes.
        fast = Math.max(0, fast - 1);
      }
      // Re-detect after a move to a slower screen. Do it inside the first
      // sampling window to avoid dropping detail on a steady 60/90/100 Hz.
      if (high && now - lastFast > 440) {
        high = false;
        fast = 0;
        restart();
      }
      if (warm > 0) {
        warm -= dt;
        return;
      }
      elapsed += dt;
      frames++;
      if (dt > (high ? refresh + 0.38 : 21)) late++;
      // Chrome can deliver a 10 ms frame followed by a 6.7 ms one on
      // a 120 Hz display. Count true skipped refreshes while that jitter
      // cancels out. Cap each stall at one extra slot in the drift sum.
      drift += Math.min(2 * refresh, dt) - refresh;
      if (dt >= 1.5 * refresh) missed++;
      const slow = high && drift < 2 * refresh ? missed : late;
      // A sudden vista or a spray of particles can overwhelm the GPU
      // within one camera turn. Respond early to a cluster of misses,
      // then use a longer window to judge a more modest sustained load.
      const burst = high && elapsed >= 290 && slow >= 6 && slow * 5 >= frames && now - lastFast < 60;
      if (!burst && (elapsed < (high ? 580 : 1250) || frames < 10)) return;
      const ms = elapsed / frames;
      const overloaded = high
        ? now - lastFast < 80 && slow >= 3 && slow * 21 >= frames
        : ms > 20.8 && slow * 5 >= frames;
      if (overloaded && level < pixels.length - 1) {
        // Avoid repeated target allocation if a higher level proved
        // unsustainable. One hitch alone never lowers the resolution.
        if (now - lastRaise < 5000) retry = now + 30000;
        level++;
        warm = high ? 230 : 450;
        steady = 0;
      } else if (level && ms < (high ? 8.52 : 17.55) && slow * (high ? 40 : 18) < frames && now >= retry) {
        steady += elapsed;
        if (steady >= 7500) {
          level--;
          warm = 450;
          steady = 0;
          lastRaise = now;
        }
      } else steady = 0;
      restart();
    }
    return {
      sample,
      get pixels() {
        return pixels[level];
      }
    };
  }
  return { create };
})();
if (typeof module !== 'undefined') module.exports = InkFramePacing;
