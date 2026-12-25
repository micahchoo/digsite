// The property keys a board can sort by, for GET /boards/:id: every key its
// images hold with one JSON type throughout, and a date only when every
// value is one. That needs every value of every image, 0.7-0.9 s on a
// million-image board, and the page asks on each load and each refresh
// during an upload.
//
// So the answer is remembered with the board's newest fresh order build.
// boards/change.ts marks every order stale after any change to an image's
// properties, so an order that is fresh was built after the last change.
// The build is read BEFORE the scan: the scan is then never older than it.
// Not dropped by a NOTIFY: a lost one would leave a wrong answer for good.
import type { PropertyType, SortKey } from '@digsite/shared/board/sort';
import { pool } from '../db/pool.ts';

export type PropertyKey = {
  key: Exclude<SortKey, string>;
  label: string;
};

const memo = new Map<
  string,
  { build: string; keys: Promise<readonly PropertyKey[]> }
>();
const MEMO_ENTRIES = 256;

export async function propertyKeysOf(
  boardId: string,
): Promise<readonly PropertyKey[]> {
  const { rows } = await pool.query<{ build: string | null }>(
    `SELECT max(built_at)::text AS build FROM board_rank_state
     WHERE board_id = $1 AND NOT stale`,
    [boardId],
  );
  const build = rows[0]?.build;
  if (!build) return scan(boardId);
  const hit = memo.get(boardId);
  if (hit?.build === build) return hit.keys;
  const entry = { build, keys: scan(boardId) };
  memo.delete(boardId);
  memo.set(boardId, entry);
  if (memo.size > MEMO_ENTRIES) memo.delete(memo.keys().next().value as string);
  // A failed scan is not an answer to keep.
  entry.keys.catch(() => {
    if (memo.get(boardId) === entry) memo.delete(boardId);
  });
  return entry.keys;
}

async function scan(boardId: string): Promise<readonly PropertyKey[]> {
  const { rows } = await pool.query(
    `SELECT e.key, jsonb_typeof(e.value) AS t,
       bool_and(CASE WHEN jsonb_typeof(e.value) = 'string'
         THEN e.value #>> '{}' ~ '^\\d{4}-\\d{2}-\\d{2}$' ELSE false END) AS dates
     FROM images i, jsonb_each(i.properties) e
     WHERE i.board_id = $1
     GROUP BY e.key, jsonb_typeof(e.value)`,
    [boardId],
  );
  const typesByKey = new Map<string, Map<string, boolean>>();
  for (const r of rows) {
    const entry = typesByKey.get(r.key) ?? new Map<string, boolean>();
    entry.set(r.t, r.dates === true);
    typesByKey.set(r.key, entry);
  }
  const keys: PropertyKey[] = [];
  for (const [property, types] of typesByKey) {
    if (types.size !== 1) continue; // mixed JSON types: not sortable
    const jsonType = [...types.keys()][0];
    let type: PropertyType | null = null;
    if (jsonType === 'string') {
      type = types.get(jsonType) ? 'date' : 'text';
    } else if (jsonType === 'number') type = 'number';
    else if (jsonType === 'boolean') type = 'boolean';
    else if (jsonType === 'array') type = 'list';
    if (!type) continue;
    keys.push({ key: { property, type }, label: property });
  }
  return keys;
}
