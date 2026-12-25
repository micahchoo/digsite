// One read for two askers. The shell and the page both open a board (or a
// sheet) on one navigation, each for its own needs, at the same moment.
// While the first read is in flight a second joins it; once it settles it
// is forgotten, so nothing is ever served from here later.
//
// Only for a read made BECAUSE the page opened. A read made to see a
// change (after an upload, a rename) must not join one that started
// before it: call `api` for that.
const inFlight = new Map<string, Promise<unknown>>();

export function sharedRead<T>(key: string, read: () => Promise<T>): Promise<T> {
  const current = inFlight.get(key);
  if (current) return current as Promise<T>;
  const started = read().finally(() => {
    if (inFlight.get(key) === started) inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}
