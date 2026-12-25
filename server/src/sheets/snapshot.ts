import { mergeByVersion } from '@digsite/shared/sheet/merge';
import { type SceneElement, project } from '@digsite/shared/sheet/project';
// The sheet's persisted scene (CONTEXT.md "Snapshot", "Projection"). Merged
// by element version (shared/sheet/merge.ts) so a stale client cannot roll a
// newer save back; projected into rows so the board and other sheets learn
// a claim exists — the sheet remains the one writer of its claims.
import type { PoolClient } from 'pg';
import { pool } from '../db/pool.ts';
import { signStored } from './stamps.ts';

/** The stored scene as a client receives it, stamps signed as stored
 * (stamps.ts#signStored), so a client echoing it keeps each claim's author. */
export async function getSnapshotElements(sheetId: string): Promise<unknown[]> {
  return (await getSnapshotsElements([sheetId])).get(sheetId) ?? [];
}

/** The same for many sheets at once; a sheet never saved is absent. */
export async function getSnapshotsElements(
  sheetIds: string[],
): Promise<Map<string, unknown[]>> {
  const { rows } = await pool.query(
    'SELECT sheet_id, elements FROM sheet_snapshots WHERE sheet_id = ANY($1::uuid[])',
    [sheetIds],
  );
  return new Map(
    rows.map((r) => [r.sheet_id, signStored(r.elements, r.sheet_id)]),
  );
}

export type SaveResult = {
  elements: unknown[];
  unresolved: number;
  projectionMs: number;
};

/** The caller owns the transaction and holds the sheet row lock. */
export async function saveSnapshotAndProjectInTransaction(
  client: PoolClient,
  sheetId: string,
  incoming: unknown[],
): Promise<SaveResult> {
  const sheet = await client.query(
    'SELECT id FROM sheets WHERE id = $1 FOR UPDATE',
    [sheetId],
  );
  if (sheet.rows.length === 0) throw new Error('sheet not found');
  const { rows: saved } = await client.query(
    'SELECT elements FROM sheet_snapshots WHERE sheet_id = $1',
    [sheetId],
  );
  const stored = (saved.length ? saved[0].elements : []) as SceneElement[];
  const merged = mergeByVersion(stored, incoming as SceneElement[]);

  const start = performance.now();
  const projected = project(sheetId, merged);
  await client.query(
    `INSERT INTO sheet_snapshots (sheet_id, elements, saved_at)
     VALUES ($1, $2, now())
     ON CONFLICT (sheet_id) DO UPDATE SET elements = $2, saved_at = now()`,
    [sheetId, JSON.stringify(merged)],
  );
  await client.query('DELETE FROM regions WHERE sheet_id = $1', [sheetId]);
  await client.query('DELETE FROM edges WHERE sheet_id = $1', [sheetId]);

  // One statement per table, not per claim: this runs 1.5 s after every
  // pause in an edit, inside a transaction that holds the sheet's row.
  const { regions, edges } = projected;
  if (regions.length > 0) {
    await client.query(
      `INSERT INTO regions (sheet_id, id, source_id, image_id, fx, fy, fw, fh, label, properties)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::uuid[],
         $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::text[], $10::jsonb[])`,
      [
        sheetId,
        regions.map((r) => r.id),
        regions.map((r) => r.sourceId),
        regions.map((r) => r.imageId),
        regions.map((r) => r.fx),
        regions.map((r) => r.fy),
        regions.map((r) => r.fw),
        regions.map((r) => r.fh),
        regions.map((r) => r.label),
        regions.map((r) => JSON.stringify(r.properties)),
      ],
    );
  }
  if (edges.length > 0) {
    await client.query(
      `INSERT INTO edges (sheet_id, id, source_id, src_image_id, src_region_source_id, dst_image_id, dst_region_source_id, direction, relation, properties, confidence, note)
       SELECT $1, * FROM unnest($2::text[], $3::text[], $4::uuid[], $5::text[], $6::uuid[],
         $7::text[], $8::text[], $9::text[], $10::jsonb[], $11::text[], $12::text[])`,
      [
        sheetId,
        edges.map((e) => e.id),
        edges.map((e) => e.sourceId),
        edges.map((e) => e.source.imageId),
        edges.map((e) => e.source.regionSourceId ?? null),
        edges.map((e) => e.target.imageId),
        edges.map((e) => e.target.regionSourceId ?? null),
        edges.map((e) => e.direction),
        edges.map((e) => e.relation),
        edges.map((e) => JSON.stringify(e.properties)),
        edges.map((e) => e.confidence),
        edges.map((e) => e.note),
      ],
    );
  }

  return {
    elements: merged,
    unresolved: projected.unresolved,
    projectionMs: performance.now() - start,
  };
}

/** Merges and projects one scene in a transaction. Every writer takes the
 * sheet row lock before reading the saved scene, so concurrent room saves
 * cannot overwrite one another from the same stale snapshot. */
export async function saveSnapshotAndProject(
  sheetId: string,
  incoming: unknown[],
): Promise<SaveResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await saveSnapshotAndProjectInTransaction(
      client,
      sheetId,
      incoming,
    );
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
