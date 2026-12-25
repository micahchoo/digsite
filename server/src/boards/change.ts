// Board change: the one way to say what a board's tiles draw has changed
// (.claude/rules/tile-pixels-change-the-build.md). Browsers keep a tile
// for good under its build token, so every change to pixels, status or
// order must end in a new build, and in this order:
//
//   1. publish each repainted ladder page, so other processes drop it,
//      as soon as it is written (pagesRepainted) — before any status
//      that makes a tile draw the page as final;
//   2. mark every order of the board that it can move stale;
//   3. invalidate this process and tell the others the ranks moved
//      (2 and 3 are boardChanged, or changeBoard with the write itself).
//
// NOTIFY delivers in commit order, and ranks.ts#rankOrder runs
// invalidation.ts#catchUp on the first sight of a build. So a process
// that meets the new build has already dropped the pages it replaced.
// Reverse 1 and 2 and it could draw the new build from old pages.
//
// Before this module the sequence was written out by five writers in
// three different ways. The seam lint in the rule forbids the raw calls
// anywhere else.
import type { LadderSize } from '@digsite/shared/board/ladder';
import { type Sort, sortId } from '@digsite/shared/board/sort';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../db/pool.ts';
import { invalidate, publish } from './invalidation.ts';

export type Repainted = { s: LadderSize; page: number }[];

/** Ladder pages this process has just written: every other process drops
 * its copy. Call it right after the write, and call boardChanged after
 * whatever else the change touches. */
export async function pagesRepainted(
  boardId: string,
  repainted: Repainted,
): Promise<void> {
  await publish(
    ...repainted.map(({ s, page }) => ({
      kind: 'page' as const,
      boardId,
      s,
      page,
    })),
  );
}

/** The board's tiles may draw something new: a picture was added,
 * painted, failed, edited or moved. Ends in a new build of every order, or
 * of `sorts` alone when the change can move no other: each order marked
 * has its coarse tiles thrown away, 24 s of drawing on a million images.
 *
 * Marks a row already stale too: ranks.ts#rebuildRank tells by the row's
 * version that a change landed while it ran. */
export async function boardChanged(
  boardId: string,
  sorts?: readonly Sort[],
): Promise<void> {
  const sortIds = sorts?.map(sortId);
  await markStale(pool, boardId, sortIds);
  await invalidate({ kind: 'ranks', boardId, sortIds });
}

/** `write` and the mark in one transaction, for a write whose retry would
 * find nothing left to change and so never mark: a property edit saved a
 * second time after its first mark failed left the order wrong until some
 * other change. `write` answers whether it changed anything. */
export async function changeBoard(
  boardId: string,
  write: (client: PoolClient) => Promise<boolean>,
): Promise<void> {
  const client = await pool.connect();
  let changed: boolean;
  try {
    await client.query('BEGIN');
    changed = await write(client);
    if (changed) await markStale(client, boardId);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  if (changed) await invalidate({ kind: 'ranks', boardId });
}

async function markStale(
  db: Pool | PoolClient,
  boardId: string,
  sortIds?: readonly string[],
): Promise<void> {
  await db.query(
    `UPDATE board_rank_state SET stale = true
     WHERE board_id = $1 AND ($2::text[] IS NULL OR sort_id = ANY($2))`,
    [boardId, sortIds ?? null],
  );
}
