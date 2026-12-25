// A sheet through a lost connection, on the real server: what is drawn
// while away is saved on return, the page says so meanwhile, and two people
// drawing at the same moment both keep their work. All three lost edits
// with nothing said until 2026-12-24.
import { createCanvas } from '@napi-rs/canvas';
import { type BrowserContext, type Page, chromium } from 'playwright';
import { SERVER, WEB, signIn } from './session.ts';

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

type Box = { fx: number; fy: number; fw: number; fh: number };
interface SheetWindow extends Window {
  __digsite?: {
    getElements(): { isDeleted?: boolean; customData?: { label?: string } }[];
    drawRegion(imageId: string, box: Box, label: string): string | null;
  };
}

const labelsOn = (page: Page) =>
  page.evaluate(() =>
    ((window as SheetWindow).__digsite?.getElements() ?? [])
      .filter((e) => !e.isDeleted)
      .map((e) => e.customData?.label ?? ''),
  );

async function waitForLabel(page: Page, label: string) {
  await page.waitForFunction(
    (wanted) =>
      (window as SheetWindow).__digsite
        ?.getElements()
        .some((e) => e.customData?.label === wanted),
    label,
    { timeout: 20_000 },
  );
}

async function main() {
  const owner = await signIn('owner@example.test', 'password1234');
  const groups = await owner.get<{ id: string; name: string }[]>('/groups');
  const group = groups.json.find((g) => g.name === 'Lab');
  assert(group, 'seeded Lab group missing');
  const board = await owner.post<{ id: string }>(`/groups/${group.id}/boards`, {
    name: `Reconnect ${Date.now()}`,
    open: true,
  });
  assert(board.status === 200, 'board creation failed');
  const browser = await chromium.launch();
  try {
    const canvas = createCanvas(64, 64);
    canvas.getContext('2d').fillRect(0, 0, 64, 64);
    const form = new FormData();
    form.append(
      'files',
      new Blob([new Uint8Array(canvas.toBuffer('image/png'))], {
        type: 'image/png',
      }),
      'one.png',
    );
    const upload = await owner.postForm<{ id: string }[]>(
      `/boards/${board.json.id}/images`,
      form,
    );
    const imageId = upload.json[0]?.id;
    assert(imageId, 'upload failed');
    const sheet = await owner.post<{ id: string }>(
      `/boards/${board.json.id}/sheets`,
      { name: 'Reconnect', imageIds: [imageId] },
    );
    assert(sheet.status === 200, 'sheet creation failed');

    const open = async (): Promise<{ context: BrowserContext; page: Page }> => {
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: 'better-auth.session_token',
          value: owner.cookie.split('=').slice(1).join('='),
          url: SERVER,
        },
      ]);
      return { context, page: await context.newPage() };
    };
    const show = async (page: Page) => {
      await page.goto(`${WEB}/s/${sheet.json.id}`);
      await page.waitForFunction(
        () =>
          ((window as SheetWindow).__digsite?.getElements().length ?? 0) > 0,
      );
    };
    const draw = (page: Page, label: string, fx: number) =>
      page.evaluate(
        ({ id, label, fx }) =>
          (window as SheetWindow).__digsite?.drawRegion(
            id,
            { fx, fy: 0.1, fw: 0.1, fh: 0.1 },
            label,
          ),
        { id: imageId, label, fx },
      );

    const a = await open();
    // The network between this page and the server, cut and mended at will.
    let down = false;
    const live = new Set<{ close(): Promise<void> }>();
    await a.context.routeWebSocket(/socket\.io/, (ws) => {
      if (down) {
        void ws.close();
        return;
      }
      ws.connectToServer();
      live.add(ws);
    });
    await a.context.route(/socket\.io/, (route) =>
      down ? route.abort() : route.continue(),
    );
    await show(a.page);
    const b = await open();
    await show(b.page);
    await draw(a.page, 'before', 0.1);
    await waitForLabel(b.page, 'before');

    down = true;
    for (const ws of live) await ws.close();
    live.clear();
    const notice = a.page.getByTestId('sheet-offline');
    await notice.waitFor({ timeout: 15_000 });
    await draw(a.page, 'while away', 0.3);
    await draw(b.page, 'by the other', 0.5);
    console.log('PASS: a sheet out of its room says so');

    down = false;
    await waitForLabel(b.page, 'while away');
    await waitForLabel(a.page, 'by the other');
    await notice.waitFor({ state: 'detached' });
    await draw(a.page, 'after', 0.7);
    await waitForLabel(b.page, 'after');
    console.log(
      'PASS: back in the room, both sides have what the other drew meanwhile',
    );

    await Promise.all([
      draw(a.page, 'same moment a', 0.2),
      draw(b.page, 'same moment b', 0.6),
    ]);
    // A new page sees only what the server holds; wait out the save.
    await Bun.sleep(4_000);
    const c = await open();
    await show(c.page);
    await waitForLabel(c.page, 'after');
    const kept = await labelsOn(c.page);
    for (const label of [
      'before',
      'while away',
      'by the other',
      'after',
      'same moment a',
      'same moment b',
    ])
      assert(kept.includes(label), `"${label}" was not saved: ${kept}`);
    console.log('PASS: every edit was saved, those of the same moment too');
    for (const { context } of [a, b, c]) await context.close();
  } finally {
    await browser.close();
    await owner.del(`/boards/${board.json.id}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
