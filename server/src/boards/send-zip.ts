// A zip download at the reader's pace. Writing without waiting put the
// whole archive (2 GB at most) in this process's memory for one slow
// reader, and went on reading every original for one who had left
// (2026-12-24).
//
// Bun 1.3's node:http says less than Node's about a reader who leaves:
// `res` gets no 'close' and no 'drain', `res.destroyed` stays undefined
// and `res.write` goes back to answering true. Only `req` closes. Waiting
// on `res` alone waits for ever.
import type { Ctx } from '../http.ts';
import { ZipWriter } from './zip.ts';

/** Adds one entry; resolves when there is room for the next. Rejects when
 * the reader has left, which ends `fill` and is not an error. */
export type AddEntry = (name: string, bytes: Uint8Array) => Promise<void>;

class ReaderLeft extends Error {}

/** Answers `ctx` with a zip named `file`, holding what `fill` adds. */
export async function sendZip(
  ctx: Pick<Ctx, 'req' | 'res'>,
  file: string,
  fill: (add: AddEntry) => Promise<void>,
): Promise<void> {
  const { req, res } = ctx;
  let left = req.destroyed;
  let full = false;
  let wake: (() => void) | null = null;
  const go = () => {
    full = false;
    wake?.();
    wake = null;
  };
  // One pair of listeners for the whole answer, not one per entry.
  res.on('drain', go);
  req.once('close', () => {
    left = true;
    go();
  });

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file)}`,
    'Cache-Control': 'private, no-store',
  });
  const zip = new ZipWriter((chunk) => {
    if (!left && !res.write(chunk)) full = true;
  });
  try {
    await fill(async (name, bytes) => {
      if (left) throw new ReaderLeft();
      zip.add(name, bytes);
      if (full && !left) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (left) throw new ReaderLeft();
    });
    zip.finish();
    res.end();
  } catch (error) {
    if (error instanceof ReaderLeft) return;
    // The 200 is already sent. A cut connection is a failed download; an
    // ended one would be a short zip that looks whole.
    console.error(`[zip] ${file} failed part way`, error);
    req.socket.destroy();
  }
}
