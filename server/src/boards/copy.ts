// Copy to another board (CONTEXT.md "Image intake"): pictures of one board
// become images of another, with their names, properties and kept camera
// sources, never their claims. Each goes through intake like any upload,
// as an original already (no conversion), so the target's quota and its
// duplicate check apply: a picture whose bytes are already on the target
// is skipped with where it is.
import { pool } from '../db/pool.ts';
import { storageFromEnv } from '../storage/index.ts';
import { type Examined, examine } from './intake.ts';
import { originalKey, sourceKey } from './paths.ts';

export const COPY_MAX = 500;

export type CopySkip = { id: string; reason: string };

/** Each picture to copy, examined against the target board, one at a time
 * as intake's `storeAll` asks for it: 500 originals read before the first
 * was stored could take the API's whole memory. So the second of two equal
 * pictures finds the first already there, and is skipped like any other.
 * What cannot be copied is added to `skipped`. */
export async function* examineCopies(
  fromBoardId: string,
  toBoardId: string,
  imageIds: string[],
  skipped: CopySkip[],
): AsyncGenerator<Examined> {
  const { rows } = await pool.query(
    `SELECT id, name, sha256, properties, missing, source_sha256, source_format
     FROM images WHERE board_id = $1 AND id = ANY($2::uuid[])`,
    [fromBoardId, imageIds],
  );
  const byId = new Map(rows.map((r) => [r.id as string, r]));
  const storage = storageFromEnv();
  for (const id of imageIds) {
    const row = byId.get(id);
    if (!row) {
      skipped.push({ id, reason: 'not on the source board' });
      continue;
    }
    if (row.missing) {
      skipped.push({ id, reason: 'deleted' });
      continue;
    }
    const bytes = await storage.get(originalKey(fromBoardId, row.sha256));
    if (!bytes) {
      skipped.push({ id, reason: 'its original is missing' });
      continue;
    }
    const kept =
      row.source_sha256 && row.source_format
        ? await storage.get(sourceKey(fromBoardId, row.source_sha256))
        : null;
    const examined = await examine(
      toBoardId,
      {
        name: row.name,
        bytes,
        properties: row.properties,
        asStored: kept
          ? { source: { bytes: kept, format: row.source_format } }
          : {},
      },
      { skipDuplicates: true },
    );
    if (examined.ok) yield examined;
    else skipped.push({ id, reason: examined.reason });
  }
}
