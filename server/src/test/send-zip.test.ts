// A zip goes at its reader's pace: a slow reader holds back the reading of
// originals, one who leaves ends it, and a patient one gets it all. Raw
// sockets, because fetch hides both.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Server, createServer } from 'node:http';
import { type AddressInfo, type Socket, connect } from 'node:net';
import { sendZip } from '../boards/send-zip.ts';

const ENTRIES = 40;
const ENTRY = new Uint8Array(1024 * 1024).fill(7);

let server: Server;
let added = 0;
let settled: Promise<void>;
let failAt = Number.POSITIVE_INFINITY;

beforeAll(async () => {
  server = createServer((req, res) => {
    added = 0;
    settled = sendZip({ req, res }, 'pictures.zip', async (add) => {
      for (let i = 0; i < ENTRIES; i++) {
        if (i === failAt) throw new Error('storage went away');
        added++;
        await add(`${i}.bin`, ENTRY);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

/** A reader that has the first bytes and then reads nothing more. */
async function stalledReader(): Promise<{ socket: Socket; first: Buffer }> {
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  socket.on('error', () => {});
  const first = await new Promise<Buffer>((resolve) => {
    socket.once('data', (bytes: Buffer) => {
      socket.pause();
      resolve(bytes);
    });
    socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  });
  return { socket, first };
}

const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([
    work.then(() => 'done'),
    Bun.sleep(ms).then(() => 'still waiting'),
  ]);

describe('sending a zip', () => {
  test('waits for a slow reader, then sends the rest', async () => {
    const { socket, first } = await stalledReader();
    await Bun.sleep(300);
    expect(added).toBeLessThan(ENTRIES);
    const chunks: Buffer[] = [first];
    socket.on('data', (c: Buffer) => chunks.push(c));
    const ended = new Promise((resolve) => socket.once('end', resolve));
    socket.resume();
    expect(await within(8000, ended)).toBe('done');
    expect(added).toBe(ENTRIES);
    const all = Buffer.concat(chunks);
    expect(all.length).toBeGreaterThan(ENTRIES * ENTRY.length);
    // The end-of-archive record: the zip is whole.
    expect(all.includes(Buffer.from([0x50, 0x4b, 5, 6]))).toBe(true);
  }, 15_000);

  test('stops when the reader leaves', async () => {
    const { socket } = await stalledReader();
    await Bun.sleep(300);
    socket.destroy();
    expect(await within(3000, settled)).toBe('done');
    expect(added).toBeLessThan(ENTRIES);
  }, 10_000);

  test('a failure part way cuts the connection, never ends a short zip', async () => {
    failAt = 2;
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const outcome = await fetch(url)
      .then((r) => r.arrayBuffer())
      .then(
        () => 'whole',
        () => 'broken',
      );
    failAt = Number.POSITIVE_INFINITY;
    expect(outcome).toBe('broken');
  });
});
