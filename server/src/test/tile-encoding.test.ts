// A tile's encoding must lose nothing: browsers keep a tile for a year
// under its build, and a change of pixels would need a new build of every
// board (.claude/rules/tile-pixels-change-the-build.md).
import { expect, test } from 'bun:test';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { encodeTile } from '../boards/tile-encoding.ts';

test('every pixel survives: thin colour, noise and the background', async () => {
  const canvas = createCanvas(256, 256);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#222';
  ctx.fillRect(0, 0, 256, 256);
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % 256;
  };
  for (let y = 0; y < 128; y++)
    for (let x = 0; x < 128; x++) {
      ctx.fillStyle = `rgb(${next()}, ${next()}, ${next()})`;
      ctx.fillRect(x, y, 1, 1);
    }
  ctx.fillStyle = '#f00';
  for (let y = 130; y < 256; y += 2) ctx.fillRect(130, y, 120, 1);
  const before = ctx.getImageData(0, 0, 256, 256).data;

  const back = createCanvas(256, 256);
  const backCtx = back.getContext('2d');
  backCtx.drawImage(await loadImage(encodeTile(canvas)), 0, 0);
  const after = backCtx.getImageData(0, 0, 256, 256).data;
  expect(Buffer.compare(Buffer.from(after), Buffer.from(before))).toBe(0);
});
