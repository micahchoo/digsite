// GET /boards/:id/find?sort=&q=&filter= (docs/phases/6-product.md "Find and
// filter"): matches under the given sort, as ranks. Postgres filters the
// board's images; their ranks come from the sort's decoded order
// (ranks.ts#rankOrder). Measured on a 1,000,000-image board: 63 ms for
// 62,564 matches, where joining the old board_ranks table took 4.9 s.
import type { Sort } from '@digsite/shared/board/sort';
import { SHEET_LIMIT } from '@digsite/shared/sheet/elements';
import { termsMeaning } from '@digsite/shared/sheet/sense';
import { pool } from '../db/pool.ts';
import { type FilterClause, buildFilterSql } from './filter.ts';
import { type Build, rankOf } from './ranks.ts';
import { aliasesOf } from './vocabulary.ts';

/** Matches by what sheets have claimed about an image (CONTEXT.md "Making
 * sense"): a region with this label, an edge with this relation at either
 * end, or any claim at all. Terms match through aliases. */
export type ClaimFilter = {
  label?: string;
  relation?: string;
  annotated?: boolean;
};

const RANKS_CAP = 10_000;

// A claim filter starts from the board's claims, which are few, and not
// from its images: asked once per image, "has any claim" took 1.4 s on a
// million of them for a handful of matches (2026-12-24). $1 is the board.
// A subquery, never a join: filter.ts names `properties` bare, and a join
// would repeat an image with two claims.
function claimedImages(
  table: 'regions' | 'edges',
  column: 'image_id' | 'src_image_id' | 'dst_image_id',
  condition = 'true',
): string {
  return `SELECT c.${column} FROM ${table} c
    JOIN sheets s ON s.id = c.sheet_id AND s.board_id = $1
    WHERE ${condition}`;
}

/** The images at either end of the board's connections. */
function connectedImages(condition?: string): string {
  return `${claimedImages('edges', 'src_image_id', condition)}
    UNION ${claimedImages('edges', 'dst_image_id', condition)}`;
}

/** A find term as a LIKE pattern that matches it literally, anywhere:
 * `%`, `_` and the escape character itself would otherwise be wildcards,
 * so a search for "_" matched every image. */
export function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** The widest rank window one find may ask for. */
export const FIND_WINDOW_MAX = 20_000;

export type FindResult = { ranks: number[]; imageIds: string[]; count: number };

export async function findRanks(
  build: Build,
  q: string | null,
  filter: FilterClause[],
  claims: ClaimFilter = {},
  /** Only ranks from..to, both ends in, every match inside with no cap:
   * the map dims what it shows, wherever it is (FIND_WINDOW_MAX wide). */
  window?: { from: number; to: number },
): Promise<FindResult> {
  const { boardId, order } = build;
  const params: unknown[] = [boardId];
  const conditions: string[] = [];

  const trimmedQ = (q ?? '').trim();
  if (trimmedQ) {
    // search_text is the name and every property value, separated so a
    // term never matches across two (0022_image_search_text.sql); its
    // trigram index serves the substring match.
    params.push(containsPattern(trimmedQ));
    conditions.push(`i.search_text ILIKE $${params.length}`);
  }

  if (filter.length > 0) {
    const built = await buildFilterSql(build, filter, params.length + 1);
    conditions.push(`(${built.sql})`);
    params.push(...built.params);
  }

  if (claims.label || claims.relation) {
    const aliases = await aliasesOf(boardId);
    if (claims.label) {
      params.push(termsMeaning(claims.label, aliases.label));
      conditions.push(
        `i.id IN (${claimedImages('regions', 'image_id', `c.label = ANY($${params.length}::text[])`)})`,
      );
    }
    if (claims.relation) {
      params.push(termsMeaning(claims.relation, aliases.relation));
      conditions.push(
        `i.id IN (${connectedImages(`c.relation = ANY($${params.length}::text[])`)})`,
      );
    }
  }
  if (claims.annotated) {
    conditions.push(
      `i.id IN (${claimedImages('regions', 'image_id')}
        UNION ${connectedImages()})`,
    );
  }

  if (window) {
    // The window's slots come straight from the order: the query then
    // reads at most FIND_WINDOW_MAX images, not the board.
    params.push([...order.slotOfRank.subarray(window.from, window.to + 1)]);
    conditions.push(`i.slot = ANY($${params.length}::int[])`);
  }
  const where = conditions.length ? `AND ${conditions.join(' AND ')}` : '';
  // Slots only, as array rows: a broad query can match most of a board,
  // and a uuid per match was most of the cost (872,133 matches: 7.6 s).
  const { rows } = await pool.query<[number]>({
    text: `SELECT i.slot FROM images i WHERE i.board_id = $1 ${where}`,
    values: params,
    rowMode: 'array',
  });
  // An image uploaded after this build has no rank yet; it is not on the
  // map, so it is not a match on it either.
  const ranks = new Int32Array(rows.length);
  let count = 0;
  for (const [slot] of rows) {
    const rank = rankOf(order, slot);
    if (rank >= 0) ranks[count++] = rank;
  }
  const sorted = ranks.subarray(0, count).sort();
  const first = [...sorted.subarray(0, SHEET_LIMIT)].map(
    (rank) => order.slotOfRank[rank] as number,
  );
  const { rows: idRows } = await pool.query(
    'SELECT slot, id FROM images WHERE board_id = $1 AND slot = ANY($2::int[])',
    [boardId, first],
  );
  const idOf = new Map(idRows.map((row) => [row.slot as number, row.id]));
  return {
    ranks: [...(window ? sorted : sorted.subarray(0, RANKS_CAP))],
    imageIds: first.map((slot) => idOf.get(slot) as string),
    count,
  };
}
