// Database trips held to a number, and what each saving must not change.
import { describe, expect, test } from 'bun:test';
import { type Sort, parseSortId } from '@digsite/shared/board/sort';
import { boardChanged } from '../boards/change.ts';
import { findRanks } from '../boards/find.ts';
import { propertyKeysOf } from '../boards/property-keys.ts';
import { buildOf, ensureRank, refreshBoardsInUse } from '../boards/ranks.ts';
import { sectionsFor } from '../boards/sections.ts';
import { pool } from '../db/pool.ts';
import { saveSnapshotAndProject } from '../sheets/snapshot.ts';
import { drain } from '../worker/index.ts';
import { schedule } from '../worker/schedule.ts';
import { statementsDuring } from './queries.ts';

const NAME: Sort = { key: 'name', dir: 'asc' };
const NEWEST: Sort = { key: 'uploaded_at', dir: 'desc' };

async function board(images: Record<string, unknown>[]) {
  const { rows } = await pool.query(
    `INSERT INTO boards (org_id, name, open, created_by, image_count)
     VALUES ('org-trips', 'trips', true, 'tester', $1) RETURNING id`,
    [images.length],
  );
  const boardId = rows[0].id as string;
  const ids: string[] = [];
  for (const [slot, properties] of images.entries()) {
    const { rows: image } = await pool.query(
      `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by, properties)
       VALUES ($1, $2, $3, $3, 200, 200, 'tester', $4) RETURNING id`,
      [boardId, slot, `img-${slot}`, properties],
    );
    ids.push(image[0].id);
  }
  return { boardId, ids };
}

async function sheet(boardId: string): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO sheets (board_id, name, created_by) VALUES ($1, 's', 'tester') RETURNING id`,
    [boardId],
  );
  return rows[0].id;
}

const base = { isDeleted: false, version: 1, versionNonce: 1 };
const picture = (imageId: string, x: number) => ({
  ...base,
  id: `el-${imageId}`,
  type: 'image',
  x,
  y: 0,
  width: 100,
  height: 100,
  customData: { kind: 'image', imageId },
});
const region = (id: string, imageId: string, x: number, label: string) => ({
  ...base,
  id,
  type: 'rectangle',
  x,
  y: 10,
  width: 20,
  height: 20,
  customData: {
    kind: 'region',
    imageId,
    label,
    properties: { quote: 'a "b", {c}\\d', tags: ['x', 'y'] },
  },
});
const edge = (id: string, from: string, to: string, relation: string) => ({
  ...base,
  id,
  type: 'arrow',
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  startBinding: { elementId: from },
  endBinding: { elementId: to },
  customData: {
    kind: 'edge',
    relation,
    direction: 'forward',
    properties: { n: 1 },
  },
});

describe('saving a sheet', () => {
  test('takes the same number of trips however many claims it holds, and stores each', async () => {
    const { boardId, ids } = await board([{}, {}]);
    const [a, b] = ids as [string, string];
    const scene = (n: number) => [
      picture(a, 0),
      picture(b, 300),
      ...Array.from({ length: n }, (_, i) => region(`r${i}`, a, i, `l${i}`)),
      ...Array.from({ length: n }, (_, i) =>
        edge(`e${i}`, i % 2 ? `r${i}` : `el-${a}`, `el-${b}`, `rel${i}`),
      ),
    ];
    const one = await statementsDuring(async () =>
      saveSnapshotAndProject(await sheet(boardId), scene(1)),
    );
    const id = await sheet(boardId);
    const many = await statementsDuring(() =>
      saveSnapshotAndProject(id, scene(20)),
    );
    // `one` also made its sheet.
    expect(many.statements.length).toBe(one.statements.length - 1);

    const { rows: regions } = await pool.query(
      'SELECT * FROM regions WHERE sheet_id = $1 ORDER BY source_id',
      [id],
    );
    expect(regions).toHaveLength(20);
    const r3 = regions.find((r) => r.source_id === 'r3');
    expect(r3.label).toBe('l3');
    expect(r3.image_id).toBe(a);
    expect(r3.fx).toBeCloseTo(0.03);
    expect(r3.properties).toEqual({
      quote: 'a "b", {c}\\d',
      tags: ['x', 'y'],
    });
    const { rows: edges } = await pool.query(
      'SELECT * FROM edges WHERE sheet_id = $1',
      [id],
    );
    expect(edges).toHaveLength(20);
    const e3 = edges.find((e) => e.source_id === 'e3');
    expect(e3.relation).toBe('rel3');
    expect([e3.src_region_source_id, e3.dst_region_source_id]).toEqual([
      'r3',
      null,
    ]);
    expect(e3.confidence).toBeNull();
    expect(e3.properties).toEqual({ n: 1 });
  });
});

describe('find by claims', () => {
  test('matches every claimed image once: both ends, missing ones too, with other filters', async () => {
    const { boardId, ids } = await board([
      { site: 'x' },
      { site: 'y' },
      { site: 'x' },
      { site: 'x' },
    ]);
    const [a, b, c, d] = ids as [string, string, string, string];
    const id = await sheet(boardId);
    await saveSnapshotAndProject(id, [
      picture(a, 0),
      picture(b, 300),
      picture(c, 600),
      region('r1', a, 5, 'jar'),
      region('r2', a, 50, 'jar'),
      edge('e1', `el-${b}`, `el-${c}`, 'near'),
    ]);
    await pool.query('UPDATE images SET missing = true WHERE id = $1', [c]);
    const build = await buildOf(boardId, NAME);
    const found = async (
      claims: Parameters<typeof findRanks>[3],
      filter: Parameters<typeof findRanks>[2] = [],
    ) => (await findRanks(build, null, filter, claims)).imageIds;
    expect(await found({ annotated: true })).toEqual([a, b, c]);
    expect(await found({ label: 'jar' })).toEqual([a]);
    expect(await found({ relation: 'near' })).toEqual([b, c]);
    expect(
      await found({ annotated: true }, [{ key: 'site', op: 'eq', value: 'x' }]),
    ).toEqual([a, c]);
    expect(await found({})).toEqual([a, b, c, d]);
    const windowed = await findRanks(
      build,
      null,
      [],
      { annotated: true },
      { from: 1, to: 1 },
    );
    expect(windowed.ranks).toEqual([1]);
  });
});

describe('the keys a board can sort by', () => {
  const scans = (statements: string[]) =>
    statements.filter((s) => s.includes('jsonb_each')).length;

  test('are scanned for once per build, and again after a change', async () => {
    const { boardId, ids } = await board([{ year: 1 }, { year: 2 }]);
    await ensureRank(boardId, NAME);
    // Two sorts, one of them never rebuilt again: it must not stop the memo.
    await ensureRank(boardId, NEWEST);
    const first = await statementsDuring(() =>
      Promise.all([propertyKeysOf(boardId), propertyKeysOf(boardId)]),
    );
    expect(scans(first.statements)).toBe(1);
    expect(first.result[0]).toEqual([
      { key: { property: 'year', type: 'number' }, label: 'year' },
    ]);
    const again = await statementsDuring(() => propertyKeysOf(boardId));
    expect(scans(again.statements)).toBe(0);

    await pool.query('UPDATE images SET properties = $1 WHERE id = $2', [
      { year: 1, day: '1987-03-14' },
      ids[0],
    ]);
    await boardChanged(boardId);
    const labels = async () =>
      (await propertyKeysOf(boardId)).map((k) => k.label).sort();
    expect(await labels()).toEqual(['day', 'year']);
    await ensureRank(boardId, NAME);
    expect(await labels()).toEqual(['day', 'year']);
    const settled = await statementsDuring(labels);
    expect(scans(settled.statements)).toBe(0);
  });
});

describe('the rank-rebuild job', () => {
  const stateOf = async (boardId: string, sortId: string) =>
    (
      await pool.query(
        `SELECT stale, materialised_at, last_requested_at FROM board_rank_state
         WHERE board_id = $1 AND sort_id = $2`,
        [boardId, sortId],
      )
    ).rows[0];
  const age = (boardId: string, sortId: string, days: number) =>
    pool.query(
      `UPDATE board_rank_state SET last_requested_at = now() - make_interval(days => $3)
       WHERE board_id = $1 AND sort_id = $2`,
      [boardId, sortId, days],
    );

  test('leaves alone a sort nobody has asked for in a week, until they do', async () => {
    const { boardId } = await board([{}, {}]);
    const old = parseSortId('name.asc') as Sort;
    await ensureRank(boardId, old);
    await ensureRank(boardId, NEWEST);
    await age(boardId, 'name.asc', 8);
    await age(boardId, 'uploaded_at.desc', 3);
    await boardChanged(boardId);
    await schedule('rank-rebuild', { boardId }, 'soon');
    await drain();
    expect((await stateOf(boardId, 'name.asc')).stale).toBe(true);
    const kept = await stateOf(boardId, 'uploaded_at.desc');
    expect(kept.stale).toBe(false);
    expect(kept.materialised_at).not.toBeNull();
    // The job is not a reader: it must not keep the sort in use.
    expect(Date.now() - kept.last_requested_at.getTime()).toBeGreaterThan(
      2 * 86_400_000,
    );

    // Its next reader gets a fresh order, and its coarse tiles come back.
    expect((await buildOf(boardId, old)).order.slotOfRank).toHaveLength(2);
    await drain();
    const back = await stateOf(boardId, 'name.asc');
    expect(back.stale).toBe(false);
    expect(back.materialised_at).not.toBeNull();
  });

  test('draws a sort whose reader rebuilt it before the job ran', async () => {
    const { boardId } = await board([{}]);
    await ensureRank(boardId, NAME);
    await schedule('rank-rebuild', { boardId }, 'soon');
    await drain();
    expect((await stateOf(boardId, 'name.asc')).materialised_at).not.toBeNull();
  });
});

describe('a server start', () => {
  test('has a stale board in use rebuilt, and leaves an unused one alone', async () => {
    const used = (await board([{}, {}])).boardId;
    const unused = (await board([{}, {}])).boardId;
    for (const id of [used, unused]) {
      await ensureRank(id, NEWEST);
      await boardChanged(id);
    }
    // The first look at a sort queued one of its own.
    await pool.query(`DELETE FROM jobs WHERE payload->>'boardId' = ANY($1)`, [
      [used, unused],
    ]);
    await pool.query(
      `UPDATE board_rank_state SET last_requested_at = now() - interval '30 days'
       WHERE board_id = $1`,
      [unused],
    );
    await refreshBoardsInUse(1000);
    const { rows } = await pool.query(
      `SELECT payload->>'boardId' AS id FROM jobs
       WHERE kind = 'rank-rebuild' AND payload->>'boardId' = ANY($1)`,
      [[used, unused]],
    );
    expect(rows.map((r) => r.id)).toEqual([used]);
  });
});

describe('a property filter', () => {
  test("learns the property's type once per build, and again after a change", async () => {
    const { boardId } = await board([{ year: 1 }, { year: 2 }]);
    const find = async (value: unknown) => {
      const build = await buildOf(boardId, NAME);
      return findRanks(build, null, [
        { key: 'year', op: 'eq', value } as never,
      ]);
    };
    const scans = (statements: string[]) =>
      statements.filter((s) => s.includes('GROUP BY jsonb_typeof')).length;
    expect((await find(1)).count).toBe(1);
    const again = await statementsDuring(() => find(2));
    expect(again.result.count).toBe(1);
    expect(scans(again.statements)).toBe(0);

    await pool.query(
      `UPDATE images SET properties = '{"year":"old"}' WHERE board_id = $1`,
      [boardId],
    );
    await boardChanged(boardId);
    expect((await find('old')).count).toBe(2);
  });
});

describe('viewers who arrive together', () => {
  test('load an order and its sections once', async () => {
    const { boardId } = await board([{}, {}, {}]);
    await ensureRank(boardId, NAME);
    // Open the pool first: on one connection the first asker is done
    // before the others have begun, and this passes either way.
    await Promise.all(
      Array.from({ length: 8 }, () => pool.query('SELECT pg_sleep(0.05)')),
    );
    const { result, statements } = await statementsDuring(() =>
      Promise.all(
        Array.from({ length: 4 }, async () =>
          sectionsFor(await buildOf(boardId, NAME)),
        ),
      ),
    );
    const asked = (text: string) =>
      statements.filter((s) => s.includes(text)).length;
    expect(asked(', slot_order')).toBe(1);
    expect(asked('WHERE is_boundary')).toBe(1);
    for (const r of result) expect(r).toEqual(result[0] as typeof r);
  });
});
