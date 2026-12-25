// sheet/room-link.ts: staying in a sheet's room. A page that lost its
// connection once joined no room again, and every later edit was lost with
// nothing said (2026-12-24).
import { describe, expect, test } from 'bun:test';
import { createRoomLink } from '../src/sheet/room-link.ts';

function harness() {
  const handlers = new Map<string, (payload: never) => void>();
  const emitted: string[] = [];
  let connects = 0;
  let closed = 0;
  const socket = {
    on: (event: string, fn: (payload: never) => void) => {
      handlers.set(event, fn);
    },
    emit: (event: string) => emitted.push(event),
    connect: () => connects++,
    disconnect: () => closed++,
  };
  let timers: { at: number; fn: () => void }[] = [];
  let now = 0;
  const log: string[] = [];
  const link = createRoomLink(socket, 'sheet-1', {
    joined: () => log.push('joined'),
    denied: (reason) => log.push(`denied ${reason}`),
    present: (yes) => log.push(yes ? 'in' : 'out'),
    dropped: () => log.push('dropped'),
    after: (ms, fn) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return () => {
        timers = timers.filter((x) => x !== t);
      };
    },
  });
  return {
    link,
    log,
    emitted,
    connects: () => connects,
    closed: () => closed,
    get: (event: string, payload: unknown = undefined) =>
      handlers.get(event)?.(payload as never),
    tick: (ms: number) => {
      now += ms;
      const due = timers.filter((t) => t.at <= now);
      timers = timers.filter((t) => t.at > now);
      for (const t of due) t.fn();
    },
  };
}

const enter = (h: ReturnType<typeof harness>) => {
  h.get('connect');
  h.get('joined', { elements: [], peers: [] });
};

describe('the room link', () => {
  test('joins again on every connection, not only the first', () => {
    const h = harness();
    enter(h);
    h.get('disconnect', 'transport close');
    enter(h);
    expect(h.emitted).toEqual(['join', 'join']);
    expect(h.log).toEqual(['in', 'joined', 'out', 'in', 'joined']);
  });

  test('sends nothing the server would ignore: only from inside the room', () => {
    const h = harness();
    expect(h.link.send('scene', {})).toBe(false);
    h.get('connect');
    expect(h.link.send('scene', {})).toBe(false);
    h.get('joined', { elements: [], peers: [] });
    expect(h.link.send('scene', {})).toBe(true);
    h.get('disconnect', 'ping timeout');
    expect(h.link.send('scene', {})).toBe(false);
    expect(h.emitted).toEqual(['join', 'scene']);
  });

  test('a join that failed on the server is tried again, waiting longer each time', () => {
    const h = harness();
    const fail = () => {
      h.get('connect');
      h.get('join-denied', { reason: 'error' });
      h.get('disconnect', 'io server disconnect');
    };
    fail();
    h.tick(999);
    expect(h.connects()).toBe(0);
    h.tick(1);
    expect(h.connects()).toBe(1);
    fail();
    h.tick(1999);
    expect(h.connects()).toBe(1);
    h.tick(1);
    expect(h.connects()).toBe(2);
    expect(h.log).not.toContain('denied error');
  });

  test('a connection the rate limit refused is tried again', () => {
    const h = harness();
    h.get('connect');
    h.get('limited', { reason: 'socket-connect' });
    h.get('disconnect', 'io server disconnect');
    h.tick(1000);
    expect(h.connects()).toBe(1);
  });

  test('no right to the sheet is final', () => {
    const h = harness();
    h.get('connect');
    h.get('join-denied', { reason: 'not a member' });
    h.get('disconnect', 'io server disconnect');
    h.tick(60_000);
    expect(h.log).toContain('denied not a member');
    expect(h.connects()).toBe(0);
    expect(h.closed()).toBe(1);
  });

  test('scenes the rate limit dropped are asked for once, a second later', () => {
    const h = harness();
    enter(h);
    h.get('limited', { reason: 'scene-emit' });
    h.get('limited', { reason: 'scene-emit' });
    h.tick(1000);
    expect(h.log.filter((x) => x === 'dropped')).toHaveLength(1);
  });

  test('a closed page tries nothing more', () => {
    const h = harness();
    enter(h);
    h.get('disconnect', 'io server disconnect');
    h.link.stop();
    h.tick(60_000);
    expect(h.connects()).toBe(0);
  });
});
