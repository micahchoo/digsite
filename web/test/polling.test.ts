import { afterEach, beforeEach, expect, test } from 'bun:test';
import { whileVisible } from '../src/lib/polling.ts';
import { sharedRead } from '../src/lib/shared-read.ts';

const previous = { window: globalThis.window, document: globalThis.document };
const page = Object.assign(new EventTarget(), { hidden: false });

function show(visible: boolean) {
  page.hidden = !visible;
  page.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  page.hidden = false;
  Reflect.set(globalThis, 'window', { setInterval, clearInterval });
  Reflect.set(globalThis, 'document', page);
});
afterEach(() => {
  Reflect.set(globalThis, 'window', previous.window);
  Reflect.set(globalThis, 'document', previous.document);
});

test('a hidden page stops asking, and asks at once when it is seen again', async () => {
  let runs = 0;
  const stop = whileVisible(() => runs++, 20);
  await Bun.sleep(90);
  expect(runs).toBeGreaterThan(1);
  show(false);
  const whenHidden = runs;
  await Bun.sleep(90);
  expect(runs).toBe(whenHidden);
  show(true);
  expect(runs).toBe(whenHidden + 1);
  stop();
  const whenStopped = runs;
  await Bun.sleep(60);
  show(false);
  show(true);
  expect(runs).toBe(whenStopped);
});

test('a glance away shorter than the interval asks nothing extra', () => {
  let runs = 0;
  const stop = whileVisible(() => runs++, 60_000);
  show(false);
  show(true);
  expect(runs).toBe(0);
  stop();
});

test('two askers of one read share it only while it is in flight', async () => {
  let asked = 0;
  const read = async () => ++asked;
  expect(
    await Promise.all([sharedRead('a', read), sharedRead('a', read)]),
  ).toEqual([1, 1]);
  expect(await sharedRead('a', read)).toBe(2);
  const fails = async () => {
    asked++;
    throw new Error('down');
  };
  await expect(sharedRead('b', fails)).rejects.toThrow('down');
  expect(await sharedRead('b', read)).toBe(4);
});
