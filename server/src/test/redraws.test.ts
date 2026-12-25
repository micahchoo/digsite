// What a change to a board makes the server draw again, and what it must
// not lose or throw away while it does.
import { describe, expect, spyOn, test } from 'bun:test';
import type { Sort } from '@digsite/shared/board/sort';
import type { PoolClient } from 'pg';
import { boardChanged, changeBoard } from '../boards/change.ts';
import { invalidateResidentSort } from '../boards/coarse-cache.ts';
import { materialiseSort } from '../boards/materialise.ts';
import {
  ensureRank,
  forceRebuildRank,
  rankOrder,
  refreshBoardsInUse,
} from '../boards/ranks.ts';
import { tileFor } from '../boards/tiles.ts';
import { pool } from '../db/pool.ts';
import { arrangeBoard } from '../meaning/arrangement.ts';
import { MODEL, toVectorText } from '../meaning/model.ts';
import { storageFromEnv } from '../storage/index.ts';
import { drain } from '../worker/index.ts';
import { runJob } from '../worker/jobs.ts';

const NEWEST: Sort = { key: 'uploaded_at', dir: 'desc' };
const NAME: Sort = { key: 'name', dir: 'asc' };
const MEANING: Sort = { key: 'meaning', dir: 'asc' };

async function board(images: number): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO boards (org_id, name, open, created_by, image_count)
     VALUES ('org-redraws', 'redraws', true, 'tester', $1) RETURNING id`,
    [images],
  );
  await pool.query(
    `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by, status)
     SELECT $1, n, 'r-' || n, 'n' || n, 10, 10, 'tester', 'ready'
     FROM generate_series(0, $2 - 1) n`,
    [rows[0].id, images],
  );
  return rows[0].id;
}

async function stateOf(boardId: string, sortId: string) {
  const { rows } = await pool.query(
    `SELECT stale, built_at::text AS build, materialised_at IS NOT NULL AS drawn
     FROM board_rank_state WHERE board_id = $1 AND sort_id = $2`,
    [boardId, sortId],
  );
  return rows[0];
}

const coarse = (boardId: string, y = 0) =>
  tileFor(boardId, NEWEST, -3, 0, y, 16, `/redraws/${boardId}/${y}`);

describe('an order build', () => {
  test('does not wipe out a change that landed while it ran', async () => {
    const boardId = await board(3);
    await ensureRank(boardId, NAME);
    // An upload that has inserted its picture and marked the orders, not
    // yet committed: the build cannot see the picture, and waits on the
    // mark. It must not then call itself fresh.
    const upload = await pool.connect();
    let building: Promise<void>;
    try {
      await upload.query('BEGIN');
      await upload.query(
        `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by)
         VALUES ($1, 3, 'late', 'late', 10, 10, 'tester')`,
        [boardId],
      );
      await upload.query(
        'UPDATE board_rank_state SET stale = true WHERE board_id = $1',
        [boardId],
      );
      building = forceRebuildRank(boardId, NAME);
      await Bun.sleep(300);
      await upload.query('COMMIT');
    } finally {
      upload.release();
    }
    await building;
    expect((await rankOrder(boardId, NAME)).slotOfRank.length).toBe(4);
  });
});

describe('coarse tiles', () => {
  test('are drawn after the first look at a sort, once', async () => {
    const boardId = await board(40);
    await coarse(boardId);
    await drain();
    expect(await stateOf(boardId, 'uploaded_at.desc')).toMatchObject({
      stale: false,
      drawn: true,
    });
    await coarse(boardId);
    const { rows } = await pool.query(
      `SELECT kind FROM jobs WHERE payload->>'boardId' = $1`,
      [boardId],
    );
    expect(rows).toEqual([]);
  });

  test('survive an arrangement, which moves only the meaning sort', async () => {
    const boardId = await board(12);
    await coarse(boardId);
    await ensureRank(boardId, MEANING);
    await drain();
    const before = await stateOf(boardId, 'uploaded_at.desc');
    const meaningBefore = await stateOf(boardId, 'meaning.asc');
    expect((await coarse(boardId)).cache).toBe('resident');

    const vector = new Float32Array(512);
    vector[0] = 1;
    await pool.query(
      `INSERT INTO image_embeddings (image_id, model, board_id, slot, embedding)
       SELECT id, $2, board_id, slot, $3::halfvec FROM images WHERE board_id = $1`,
      [boardId, MODEL, toVectorText(vector)],
    );
    await arrangeBoard(boardId);
    expect(await stateOf(boardId, 'uploaded_at.desc')).toEqual(before);
    expect((await coarse(boardId)).cache).toBe('resident');

    await pool.query('UPDATE jobs SET run_after = now()');
    await drain();
    const meaning = await stateOf(boardId, 'meaning.asc');
    expect(meaning).toMatchObject({ stale: false, drawn: true });
    expect(meaning.build).not.toBe(meaningBefore.build);
    expect(await stateOf(boardId, 'uploaded_at.desc')).toEqual(before);
  });

  test('left undrawn by a change nobody followed up are drawn after a restart', async () => {
    const boardId = await board(12);
    await coarse(boardId);
    await drain();
    await boardChanged(boardId);
    await ensureRank(boardId, NEWEST); // a viewer rebuilds the order only
    expect((await stateOf(boardId, 'uploaded_at.desc')).drawn).toBe(false);
    await refreshBoardsInUse(1000);
    await drain();
    expect((await stateOf(boardId, 'uploaded_at.desc')).drawn).toBe(true);
  });

  test('are read once for many viewers, and never installed after a newer build', async () => {
    const boardId = await board(600);
    await coarse(boardId);
    await drain();
    const storage = storageFromEnv();
    const proto = Object.getPrototypeOf(storage);
    const real = proto.get as (key: string) => Promise<Uint8Array | null>;
    const reads = new Map<string, number>();
    let gate: Promise<void> = Promise.resolve();
    const spy = spyOn(proto, 'get').mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      const key = args[0] as string;
      const bytes = await real.call(this, key);
      if (key.includes('/tiles')) {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        await gate;
      }
      return bytes;
    });
    try {
      invalidateResidentSort(boardId);
      gate = Bun.sleep(100);
      await Promise.all([0, 0, 0, 0].map((y) => coarse(boardId, y)));
      expect(reads.size).toBeGreaterThan(0);
      expect(Math.max(...reads.values())).toBe(1);

      // A load of this build is still reading when the next build is made.
      invalidateResidentSort(boardId);
      let open = () => {};
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const slow = coarse(boardId);
      await Bun.sleep(150);
      await forceRebuildRank(boardId, NEWEST);
      const { version } = await rankOrder(boardId, NEWEST);
      open();
      await slow;
      expect((await coarse(boardId)).version).toBe(version);
    } finally {
      spy.mockRestore();
    }
  });

  test('of a board whose ladder pages are missing cost no memory to speak of', async () => {
    const boardId = await board(2000);
    await ensureRank(boardId, NAME);
    const before = process.memoryUsage().rss;
    await materialiseSort(boardId, NAME);
    // Each draw from a blank page used to keep a 4 MB copy of it: 4 GB.
    const grewMb = (process.memoryUsage().rss - before) / 1e6;
    expect(grewMb).toBeLessThan(1000);
  });

  test('are served one by one when loading them all together hangs or fails', async () => {
    const boardId = await board(600);
    await coarse(boardId);
    await drain();
    const proto = Object.getPrototypeOf(storageFromEnv());
    const real = proto.get as (key: string) => Promise<Uint8Array | null>;
    for (const trouble of [
      () => new Promise<never>(() => {}),
      () => Promise.reject(new Error('one bad object')),
    ]) {
      invalidateResidentSort(boardId);
      const spy = spyOn(proto, 'get').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        const key = args[0] as string;
        return key.includes('/-5/') ? trouble() : real.call(this, key);
      });
      try {
        expect((await coarse(boardId)).cache).toBe('disk');
      } finally {
        spy.mockRestore();
      }
    }
  });

  test('a change overtook are not drawn to the end', async () => {
    const boardId = await board(600);
    await ensureRank(boardId, NAME);
    const storage = storageFromEnv();
    const proto = Object.getPrototypeOf(storage);
    const { get, put } = proto;
    let written = 0;
    const spies = [
      spyOn(proto, 'get').mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        await boardChanged(boardId);
        return get.apply(this, args);
      }),
      spyOn(proto, 'put').mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        if (String(args[0]).includes(boardId)) written++;
        return put.apply(this, args);
      }),
    ];
    try {
      await materialiseSort(boardId, NAME);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(written).toBe(0);
    // And its canvases are clean for the next draw.
    await ensureRank(boardId, NAME);
    await materialiseSort(boardId, NAME);
    expect((await stateOf(boardId, 'name.asc')).drawn).toBe(true);
  });

  test('already drawn for this build are not drawn again by a job left over', async () => {
    const boardId = await board(12);
    await coarse(boardId);
    await drain();
    const drawnAt = async () =>
      (
        await pool.query(
          `SELECT materialised_at::text AS at FROM board_rank_state
           WHERE board_id = $1 AND sort_id = 'uploaded_at.desc'`,
          [boardId],
        )
      ).rows[0].at;
    const before = await drawnAt();
    expect(before).not.toBeNull();
    await runJob('materialise', { boardId, sortId: 'uploaded_at.desc' });
    expect(await drawnAt()).toBe(before);
  });
});

describe('a change to a picture', () => {
  test('is not kept when its board could not be marked', async () => {
    const boardId = await board(1);
    await ensureRank(boardId, NAME);
    const write = (client: PoolClient) =>
      client.query(
        `UPDATE images SET properties = '{"a":1}' WHERE board_id = $1`,
        [boardId],
      );
    // The mark is refused: its row is locked, and we do not wait.
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        'SELECT 1 FROM board_rank_state WHERE board_id = $1 FOR UPDATE',
        [boardId],
      );
      await expect(
        changeBoard(boardId, async (client) => {
          await client.query("SET LOCAL lock_timeout = '100ms'");
          await write(client);
          return true;
        }),
      ).rejects.toThrow();
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
    const { rows } = await pool.query(
      'SELECT properties FROM images WHERE board_id = $1',
      [boardId],
    );
    expect(rows[0].properties).not.toEqual({ a: 1 });

    await changeBoard(boardId, async (client) => {
      await write(client);
      return true;
    });
    expect((await stateOf(boardId, 'name.asc')).stale).toBe(true);
  });
});
