// One upload (CONTEXT.md "Image", "Slot"): the request does the cheap,
// synchronous part only — sha256, store the raw original, assign the next
// slot, insert a `pending` row and enqueue its `ladder` job in one
// transaction, then says the board changed (change.ts). See docs/phases/1-map.md
// "Upload as a worker": decoding, the 4096-px cap, and painting the ladder
// all moved to worker/jobs.ts#runLadderJob. Both the multipart route
// (boards/routes.ts) and the tus `onUploadFinish` hook (boards/tus.ts) call
// this same function — it is the one ingest path either way.
//
// A pending row's width/height are 0 (images.width/height stay NOT NULL,
// unchanged by this phase) until the worker decodes the original and sets
// the real values alongside status = 'ready'.
import { createHash } from 'node:crypto';
import { pool } from '../db/pool.ts';
import { storageFromEnv } from '../storage/index.ts';
import { release, reserve } from '../storage/quota.ts';
import { ensureRoomFor } from '../storage/room.ts';
import { schedule } from '../worker/schedule.ts';
import { boardChanged } from './change.ts';
import { originalKey, sourceKey } from './paths.ts';

export type UploadedImage = { id: string; slot: number; status: 'pending' };

/** A camera file kept beside its JPEG (intake.ts). */
export type Source = { bytes: Uint8Array; format: string };

/** Adds the picture and says the board changed. */
export async function uploadOne(
  ...args: Parameters<typeof addImage>
): Promise<UploadedImage> {
  const image = await addImage(...args);
  await boardChanged(args[0]);
  return image;
}

/** Adds the picture and leaves boardChanged to the caller, for a batch
 * that says it once: each call drops the board's tiles in every process
 * and makes the next reader rebuild its order. A caller that dies before
 * saying so loses nothing for long: the ladder job queued here says it
 * again when it paints. */
export async function addImage(
  boardId: string,
  userId: string,
  filename: string,
  bytes: Uint8Array,
  properties: Record<string, unknown> = {},
  contentType = 'application/octet-stream',
  source?: Source,
): Promise<UploadedImage> {
  await ensureRoomFor(bytes.length + (source?.bytes.length ?? 0));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sourceSha = source
    ? createHash('sha256').update(source.bytes).digest('hex')
    : null;

  const storage = storageFromEnv();
  const key = originalKey(boardId, sha256);
  // Content-addressed by sha256 within a board (docs/README's "Known
  // deviation" note is unrelated) — two uploads of the same bytes already
  // share one object, so a second upload never overwrites the first.
  // The group pays for each object it newly stores (storage/quota.ts),
  // claimed before the write and given back if the write fails.
  const kept = source && sourceSha ? sourceKey(boardId, sourceSha) : null;
  const originalNew = !(await storage.exists(key));
  const sourceNew = kept !== null && !(await storage.exists(kept));
  const claim =
    (originalNew ? bytes.length : 0) +
    (sourceNew && source ? source.bytes.length : 0);
  await reserve(boardId, claim);
  try {
    if (originalNew) await storage.put(key, bytes, contentType);
    if (sourceNew && kept && source) {
      await storage.put(kept, source.bytes, 'application/octet-stream');
    }
  } catch (error) {
    await release(boardId, claim);
    throw error;
  }

  const client = await pool.connect();
  let imageId: string;
  let slot: number;
  try {
    await client.query('BEGIN');
    const slotRes = await client.query(
      'UPDATE boards SET image_count = image_count + 1 WHERE id = $1 RETURNING image_count - 1 AS slot',
      [boardId],
    );
    slot = slotRes.rows[0].slot;
    const insRes = await client.query(
      `INSERT INTO images (board_id, slot, sha256, name, width, height, uploaded_by, properties, status,
                           bytes, source_sha256, source_format, source_bytes)
       VALUES ($1,$2,$3,$4,0,0,$5,$6,'pending',$7,$8,$9,$10) RETURNING id`,
      [
        boardId,
        slot,
        sha256,
        filename,
        userId,
        JSON.stringify(properties),
        bytes.length,
        sourceSha,
        source?.format ?? null,
        source ? source.bytes.length : null,
      ],
    );
    imageId = insRes.rows[0].id;
    // With the row, never after it: nothing looks for a pending picture
    // that has no job, so a crash in between left it pending for good.
    await schedule('ladder', { boardId, imageId }, 'settle', client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return { id: imageId, slot, status: 'pending' };
}
