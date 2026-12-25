import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// GET /images/:id/preview: added for the synthetic million-image board,
// whose images have ladder pages but no original (this task's own
// coordinator note, not docs/phases/3-groups.md). Under `imageForViewing`,
// same as `GET /images/:id/original` and `/images/:id`.
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createHttpServer } from '../app.ts';
import { paintLadder } from '../boards/ladder.ts';
import { originalKey, pngPreviewKey, previewKey } from '../boards/paths.ts';
import { removeImage } from '../boards/removal.ts';
import { pool } from '../db/pool.ts';
import { storageFromEnv } from '../storage/index.ts';

let server: Server;
let base = '';

beforeAll(async () => {
  server = createHttpServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);

class Session {
  cookie = '';

  private async raw(
    method: string,
    path: string,
    init: { json?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; headers: Headers; buf: Buffer }> {
    const headers: Record<string, string> = { Origin: base, ...init.headers };
    if (this.cookie) headers.cookie = this.cookie;
    let body: string | undefined;
    if (init.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(init.json);
    }
    const res = await fetch(`${base}${path}`, { method, headers, body });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0] ?? '';
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buf };
  }

  get(path: string, headers: Record<string, string> = {}) {
    return this.raw('GET', path, { headers });
  }
  post(path: string, json?: unknown) {
    return this.raw('POST', path, { json });
  }
}

function withId(buf: Buffer): { id: string } {
  return JSON.parse(buf.toString('utf8')) as { id: string };
}

async function signUpOrIn(email: string, name: string): Promise<Session> {
  const s = new Session();
  const up = await s.post('/api/auth/sign-up/email', {
    email,
    password: 'password1234',
    name,
  });
  if (up.status === 200) return s;
  const inn = await s.post('/api/auth/sign-in/email', {
    email,
    password: 'password1234',
  });
  if (inn.status !== 200) throw new Error(`sign-in failed ${email}`);
  return s;
}

async function makeImage(
  boardId: string,
  slot: number,
  sha256: string,
  opts: { missing?: boolean } = {},
) {
  const { rows } = await pool.query(
    `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by, missing)
     VALUES ($1,$2,$3,'img',200,100,'tester',$4) RETURNING id`,
    [boardId, slot, sha256, !!opts.missing],
  );
  return rows[0].id as string;
}

function paintSquare(hue: number): Buffer {
  const size = 400;
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = `hsl(${hue}, 70%, 50%)`;
  ctx.fillRect(0, 0, size, size);
  return canvas.encodeSync('png');
}

describe('GET /images/:id/preview', () => {
  test('a synthetic image (ladder page, no original) previews as a 128px PNG', async () => {
    const ts = Date.now();
    const owner = await signUpOrIn(`preview-synth-${ts}@example.test`, 'owner');
    const group = withId(
      (await owner.post('/groups', { name: `Preview-Synth-${ts}` })).buf,
    );
    const board = withId(
      (
        await owner.post(`/groups/${group.id}/boards`, {
          name: 'B',
          open: true,
        })
      ).buf,
    );
    const boardId = board.id;

    const slot = 0;
    const sha256 = `sha-preview-synth-${ts}`;
    const imageId = await makeImage(boardId, slot, sha256);

    // Paint the ladder (8/32/128) without ever writing an original — this
    // is exactly the synthetic million-image board's own shape.
    await paintLadder(boardId, slot, paintSquare(120));
    expect(await storageFromEnv().exists(originalKey(boardId, sha256))).toBe(
      false,
    );

    const res = await owner.get(`/images/${imageId}/preview`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');

    // Asked about again, the same picture is not sent again; a different
    // tag gets it, and a picture gone missing is still a 404.
    const tag = res.headers.get('etag') as string;
    const again = await owner.get(`/images/${imageId}/preview`, {
      'If-None-Match': tag,
    });
    expect(again.status).toBe(304);
    expect(again.buf.length).toBe(0);
    expect(again.headers.get('cache-control')).toBe('private, max-age=300');
    const weak = await owner.get(`/images/${imageId}/preview`, {
      'If-None-Match': `W/${tag}`,
    });
    expect(weak.status).toBe(304);
    const other = await owner.get(`/images/${imageId}/preview`, {
      'If-None-Match': '"other"',
    });
    expect(other.status).toBe(200);
    await pool.query('UPDATE images SET missing = true WHERE id = $1', [
      imageId,
    ]);
    const gone = await owner.get(`/images/${imageId}/preview`, {
      'If-None-Match': tag,
    });
    expect(gone.status).toBe(404);

    const img = await loadImage(res.buf);
    expect(img.width).toBe(128);
    expect(img.height).toBe(128);
  });

  test('an image with a real original previews scaled to <=1024px and caches once', async () => {
    const ts = Date.now();
    const owner = await signUpOrIn(`preview-orig-${ts}@example.test`, 'owner');
    const group = withId(
      (await owner.post('/groups', { name: `Preview-Orig-${ts}` })).buf,
    );
    const board = withId(
      (
        await owner.post(`/groups/${group.id}/boards`, {
          name: 'B',
          open: true,
        })
      ).buf,
    );
    const boardId = board.id;

    const sha256 = `sha-preview-orig-${ts}`;
    const imageId = await makeImage(boardId, 0, sha256);

    // A big original (2000x1000): the preview must scale it down so the
    // longer side is at most 1024, never upscale a small one.
    const big = createCanvas(2000, 1000);
    big.getContext('2d').fillRect(0, 0, 2000, 1000);
    const storage = storageFromEnv();
    await storage.put(
      originalKey(boardId, sha256),
      big.encodeSync('png'),
      'image/png',
    );

    expect(await storage.exists(previewKey(boardId, sha256))).toBe(false);
    // One kept as PNG by an older server is replaced, not served.
    await storage.put(
      pngPreviewKey(boardId, sha256),
      big.encodeSync('png'),
      'image/png',
    );
    const res = await owner.get(`/images/${imageId}/preview`);
    expect(res.status).toBe(200);
    const img = await loadImage(res.buf);
    expect(img.width).toBe(1024);
    expect(img.height).toBe(512);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(await storage.exists(previewKey(boardId, sha256))).toBe(true);
    expect(await storage.exists(pngPreviewKey(boardId, sha256))).toBe(false);

    // Second request reads the cache — same bytes, not a re-decode.
    const cached = await owner.get(`/images/${imageId}/preview`);
    expect(cached.status).toBe(200);
    expect(cached.buf.equals(res.buf)).toBe(true);

    // Removing the picture removes this copy of it too.
    const { rows } = await pool.query('SELECT * FROM images WHERE id = $1', [
      imageId,
    ]);
    await removeImage(rows[0]);
    expect(await storage.exists(previewKey(boardId, sha256))).toBe(false);
  });

  test('a missing image 404s regardless of what is on disk', async () => {
    const ts = Date.now();
    const owner = await signUpOrIn(
      `preview-missing-${ts}@example.test`,
      'owner',
    );
    const group = withId(
      (await owner.post('/groups', { name: `Preview-Missing-${ts}` })).buf,
    );
    const board = withId(
      (
        await owner.post(`/groups/${group.id}/boards`, {
          name: 'B',
          open: true,
        })
      ).buf,
    );
    const boardId = board.id;

    const slot = 0;
    const sha256 = `sha-preview-missing-${ts}`;
    const imageId = await makeImage(boardId, slot, sha256, { missing: true });
    await paintLadder(boardId, slot, paintSquare(200));

    const res = await owner.get(`/images/${imageId}/preview`);
    expect(res.status).toBe(404);
  });
});

describe('pictures of a board', () => {
  async function boardOf(count: number, name: string) {
    const ts = `${name}-${Date.now()}`;
    const owner = await signUpOrIn(`${ts}@example.test`, 'owner');
    const group = withId((await owner.post('/groups', { name: ts })).buf);
    const { id: boardId } = withId(
      (
        await owner.post(`/groups/${group.id}/boards`, {
          name: 'B',
          open: true,
        })
      ).buf,
    );
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by, status, uploaded_at)
       SELECT $1, n, 'sha-' || n, 'img', 20, 10, 'tester', 'ready', now() + n * interval '1 second'
       FROM generate_series(0, $2 - 1) n RETURNING id`,
      [boardId, count],
    );
    await pool.query('UPDATE boards SET image_count = $2 WHERE id = $1', [
      boardId,
      count,
    ]);
    return { owner, groupId: group.id, boardId, ids: rows.map((r) => r.id) };
  }

  test('a selection of a thousand is answered whole, in its own order, with ranks', async () => {
    const { owner, boardId, ids } = await boardOf(1000, 'by-ids');
    const sort = 'uploaded_at.asc';
    const wanted = [...ids].reverse();
    const res = await owner.post(`/boards/${boardId}/images/by-ids`, {
      sort,
      ids: wanted,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-order-version')).toBeTruthy();
    const { images } = JSON.parse(res.buf.toString()) as {
      images: { id: string; rank: number }[];
    };
    expect(images.map((i) => i.id)).toEqual(wanted);
    expect(images[0]?.rank).toBe(999);

    const bad = await owner.post(`/boards/${boardId}/images/by-ids`, {
      sort,
      ids: ['not-an-id'],
    });
    expect(bad.status).toBe(400);
  });

  test('a group lists the newest painted pictures of each board, and builds no order for it', async () => {
    const { owner, groupId, boardId, ids } = await boardOf(8, 'previews');
    // Of the newest six (7..2): 7 is not painted and 6 is gone.
    await pool.query(`UPDATE images SET status = 'pending' WHERE id = $1`, [
      ids[7],
    ]);
    await pool.query('UPDATE images SET missing = true WHERE id = $1', [
      ids[6],
    ]);
    const listed = async (query: string) =>
      JSON.parse(
        (await owner.get(`/groups/${groupId}/boards${query}`)).buf.toString(),
      ) as { previewImageIds?: string[] }[];
    expect((await listed('?previews=1'))[0]?.previewImageIds).toEqual([
      ids[5] as string,
      ids[4] as string,
      ids[3] as string,
    ]);
    expect((await listed(''))[0]?.previewImageIds).toBeUndefined();
    const { rows } = await pool.query(
      'SELECT 1 FROM board_rank_state WHERE board_id = $1',
      [boardId],
    );
    expect(rows).toEqual([]);
  });
});
