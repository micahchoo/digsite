// How a tile is encoded, for both places that draw one (tiles.ts, and
// worker/tile-encode-worker.ts for the coarse levels).
//
// WebP at 100, which @napi-rs/canvas encodes LOSSLESS: the same pixels as
// the PNG it replaced, so no new order build and no redraw, about a quarter
// fewer bytes for photos and a third of the time on the event loop
// (measured 2026-12-24: 76 KB in 2.2 ms against 102 KB in 6.6 ms). At 90 a
// tile is 18 KB, but thin coloured lines smear in cells of 32 px and
// under, and every board would need a new build
// (tile-pixels-change-the-build.md).
//
// Keys and URLs still end in `.png`: renamed, every materialised tile
// would be lost and not drawn again. The bytes say what they are.
import type { Canvas } from '@napi-rs/canvas';

export const TILE_TYPE = 'image/webp';

/** Releases what was drawn into the canvas, as any encode does
 * (canvas-holds-its-sources.md). */
export function encodeTile(canvas: Canvas): Buffer {
  return canvas.encodeSync('webp', 100);
}
