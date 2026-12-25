// Repeating a read while somebody can see the answer. A tab left open in
// the background asked for its sheet's foreign claims and reach 40 times a
// minute, all day, for a page nobody was looking at.

/** Runs `run` every `ms` while the page is visible, and at once when it
 * becomes visible again. The caller makes the first run. Returns a stop
 * function. */
export function whileVisible(run: () => void, ms: number): () => void {
  let last = Date.now();
  const tick = () => {
    if (document.hidden) return;
    last = Date.now();
    run();
  };
  // Back within one interval, the answer shown is no older than usual.
  const shown = () => {
    if (Date.now() - last >= ms) tick();
  };
  const timer = window.setInterval(tick, ms);
  document.addEventListener('visibilitychange', shown);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', shown);
  };
}
