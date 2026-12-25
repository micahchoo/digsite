// Roadmap item 1: a sheet's room spans API processes. Two HTTP servers in
// one test process each carry their own Socket.IO server and Postgres
// adapter, which is exactly what two API processes are to each other: an
// edit made through one reaches a peer on the other, and presence lists
// both.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Socket, io } from 'socket.io-client';
import { createHttpServer } from '../app.ts';
import { pool } from '../db/pool.ts';

let a: Server;
let b: Server;
let baseA = '';
let baseB = '';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

beforeAll(async () => {
  a = createHttpServer();
  b = createHttpServer();
  baseA = await listen(a);
  baseB = await listen(b);
});

afterAll(async () => {
  await close(a);
  await close(b);
});

async function post(cookie: string, path: string, json: unknown) {
  const res = await fetch(`${baseA}${path}`, {
    method: 'POST',
    headers: { Origin: baseA, cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(json),
  });
  return { res, json: await res.json() };
}

async function join(
  base: string,
  cookie: string,
  sheetId: string,
  transports = ['websocket'],
) {
  const socket = io(base, {
    autoConnect: false,
    extraHeaders: { cookie },
    transports,
  });
  const joined = new Promise<void>((resolve, reject) => {
    socket.once('joined', () => resolve());
    socket.once('join-denied', reject);
    socket.once('connect_error', reject);
  });
  socket.connect();
  socket.once('connect', () => socket.emit('join', { sheetId }));
  await joined;
  return socket;
}

function next<T>(socket: Socket, event: string, test: (p: T) => boolean) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${event}`)), 5_000);
    const on = (payload: T) => {
      if (!test(payload)) return;
      clearTimeout(timer);
      socket.off(event, on);
      resolve(payload);
    };
    socket.on(event, on);
  });
}

async function openSheet(): Promise<{ cookie: string; sheet: { id: string } }> {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const signUp = await fetch(`${baseA}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { Origin: baseA, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `rooms-${suffix}@example.test`,
      password: 'password1234',
      name: 'Owner',
    }),
  });
  const cookie = signUp.headers.get('set-cookie')?.split(';')[0] ?? '';
  const group = (await post(cookie, '/groups', { name: `Rooms ${suffix}` }))
    .json as { id: string };
  const board = (
    await post(cookie, `/groups/${group.id}/boards`, {
      name: 'Board',
      open: true,
    })
  ).json as { id: string };
  const { rows } = await pool.query(
    `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by)
     VALUES ($1, 0, $2, 'one', 100, 100, 'tester') RETURNING id`,
    [board.id, `rooms-${suffix}`],
  );
  const sheet = (
    await post(cookie, `/boards/${board.id}/sheets`, {
      name: 'Across',
      imageIds: [rows[0].id],
    })
  ).json as { id: string };
  return { cookie, sheet };
}

/** What somebody who opens the sheet now is given. */
async function idsOnJoining(
  cookie: string,
  sheetId: string,
): Promise<string[]> {
  const late = io(baseA, {
    extraHeaders: { cookie },
    transports: ['websocket'],
  });
  const joined = next<{ elements: { id: string }[] }>(
    late,
    'joined',
    () => true,
  );
  late.once('connect', () => late.emit('join', { sheetId }));
  const ids = (await joined).elements.map((e) => e.id);
  late.disconnect();
  return ids;
}

async function savedIds(sheetId: string): Promise<string[]> {
  const { rows } = await pool.query(
    'SELECT elements FROM sheet_snapshots WHERE sheet_id = $1',
    [sheetId],
  );
  return (rows[0]?.elements ?? []).map((e: { id: string }) => e.id);
}

/** Waits until the element is saved, or 6 s. */
async function savedWith(sheetId: string, id: string): Promise<void> {
  const until = Date.now() + 6_000;
  while (Date.now() < until && !(await savedIds(sheetId)).includes(id))
    await Bun.sleep(50);
}

const edit = (id: string, extra: object = {}) => ({
  elements: [{ id, version: 1, versionNonce: 1, ...extra }],
});

describe('sheet rooms across API processes', () => {
  test('an edit through one server reaches a peer on the other; presence lists both', async () => {
    const { cookie, sheet } = await openSheet();

    const onA = await join(baseA, cookie, sheet.id);
    const seesTwo = next<{ peers: unknown[] }>(
      onA,
      'peers',
      (p) => p.peers.length === 2,
    );
    const onB = await join(baseB, cookie, sheet.id);
    await seesTwo;

    const edit = [{ id: 'across-edit', version: 1, versionNonce: 1 }];
    const arrives = next<{ elements: { id: string }[] }>(onB, 'scene', (p) =>
      p.elements.some((e) => e.id === 'across-edit'),
    );
    onA.emit('scene', { elements: edit });
    expect((await arrives).elements[0]?.id).toBe('across-edit');

    // A real scene is larger than a NOTIFY carries (8,000 bytes); the
    // adapter parks it in socket_io_attachments (0021).
    const big = [
      {
        id: 'across-big',
        version: 2,
        versionNonce: 2,
        note: 'x'.repeat(40_000),
      },
    ];
    const bigArrives = next<{ elements: { id: string; note?: string }[] }>(
      onB,
      'scene',
      (p) => p.elements.some((e) => e.id === 'across-big'),
    );
    onA.emit('scene', { elements: big });
    expect((await bigArrives).elements[0]?.note?.length).toBe(40_000);

    const seesOne = next<{ peers: unknown[] }>(
      onA,
      'peers',
      (p) => p.peers.length === 1,
    );
    onB.disconnect();
    await seesOne;
    onA.disconnect();
  }, 20_000);

  test('two people editing at the same moment both have their work saved', async () => {
    const { cookie, sheet } = await openSheet();
    const one = await join(baseA, cookie, sheet.id);
    const two = await join(baseA, cookie, sheet.id);
    // Each sends the scene it holds: neither has the other's edit yet.
    const arrived = next<unknown>(one, 'scene', () => true);
    one.emit('scene', {
      elements: [{ id: 'from-one', version: 1, versionNonce: 1 }],
    });
    two.emit('scene', {
      elements: [{ id: 'from-two', version: 1, versionNonce: 1 }],
    });
    await arrived;

    // Someone who joins before the save sees both edits, saved or not.
    const seen = await idsOnJoining(cookie, sheet.id);
    expect(seen).toContain('from-one');
    expect(seen).toContain('from-two');

    await savedWith(sheet.id, 'from-two');
    const ids = await savedIds(sheet.id);
    expect(ids).toContain('from-one');
    expect(ids).toContain('from-two');
    for (const socket of [one, two]) socket.disconnect();
  }, 20_000);

  test('an edit whose save failed is saved when the database is back', async () => {
    const { cookie, sheet } = await openSheet();
    const one = await join(baseA, cookie, sheet.id);
    const connect = pool.connect.bind(pool);
    let failed = 0;
    const spy = spyOn(pool, 'connect').mockImplementation(((
      ...args: unknown[]
    ) => {
      // pool.query passes a callback; a transaction does not.
      if (args.length === 0 && failed === 0) {
        failed++;
        return Promise.reject(new Error('Connection terminated unexpectedly'));
      }
      return (connect as (...a: unknown[]) => unknown)(...args);
    }) as never);
    try {
      one.emit('scene', edit('survives'));
      await savedWith(sheet.id, 'survives');
    } finally {
      spy.mockRestore();
    }
    expect(failed).toBe(1);
    expect(await savedIds(sheet.id)).toContain('survives');
    one.disconnect();
  }, 20_000);

  test('somebody who joins while a save is running sees what it saves', async () => {
    const { cookie, sheet } = await openSheet();
    const one = await join(baseA, cookie, sheet.id);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM sheets WHERE id = $1 FOR UPDATE', [
        sheet.id,
      ]);
      one.emit('scene', edit('being-saved'));
      await Bun.sleep(2_000); // past the quiet time: the save waits for the row
      expect(await savedIds(sheet.id)).not.toContain('being-saved');
      expect(await idsOnJoining(cookie, sheet.id)).toContain('being-saved');
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await savedWith(sheet.id, 'being-saved');
    expect(await savedIds(sheet.id)).toContain('being-saved');
    one.disconnect();
  }, 20_000);

  test('a scene over 1 MB is taken where only polling gets through', async () => {
    const { cookie, sheet } = await openSheet();
    const one = await join(baseA, cookie, sheet.id, ['polling']);
    one.emit('scene', edit('large', { note: 'x'.repeat(2_000_000) }));
    await savedWith(sheet.id, 'large');
    expect(await savedIds(sheet.id)).toContain('large');
    one.disconnect();
  }, 20_000);
});
