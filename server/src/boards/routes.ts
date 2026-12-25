import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
// Boards (CONTEXT.md "Board", "Image", "Tile"). See docs/design.md
// "Routes / Boards" for the fixed route shapes.
import { IDS_CAP } from '@digsite/shared/api';
import type {
  AliasesResponse,
  AllowlistRequest,
  AllowlistResponse,
  BoardFootprint,
  BoardImage,
  BoardImageWithRank,
  BoardImagesByIdsRequest,
  BoardSummary,
  CopyImagesResponse,
  CreateBoardRequest,
  CreateBoardResponse,
  DuplicateGroupsResponse,
  FindBoardResponse,
  FolderImport,
  GetBoardAllowlistResponse,
  GetBoardResponse,
  GetBoardSelectionResponse,
  GetBoardVocabularyResponse,
  GetImageResponse,
  GetSectionsResponse,
  ImageMetadata,
  LabelSuggestionsResponse,
  ListBoardImagesByIdsResponse,
  ListBoardImagesResponse,
  ListBoardsResponse,
  ListJobsResponse,
  MeaningResponse,
  PutAliasRequest,
  PutBoardSelectionRequest,
  PutBoardSelectionResponse,
  RebuildSortResponse,
  RenameBoardRequest,
  RenameBoardResponse,
  RetryJobResponse,
  Role,
  SelectionRangeRequest,
  SelectionRangeResponse,
  SortableKey,
  StartFolderImportRequest,
  UpdateBoardRequest,
  UpdateBoardResponse,
  UpdateImagePropertiesRequest,
  UpdateImagePropertiesResponse,
  UploadImageStatusesResponse,
  UploadImagesResponse,
} from '@digsite/shared/api';
import {
  GRID_LAYOUT_VERSION,
  ZOOMS,
  type Zoom,
  cellPx,
} from '@digsite/shared/board/grid';
import { ladderAddress } from '@digsite/shared/board/ladder';
import {
  type Sort,
  parseSortId,
  sortId as toSortId,
} from '@digsite/shared/board/sort';
import { SHEET_LIMIT } from '@digsite/shared/sheet/elements';
import { type Canvas, createCanvas } from '@napi-rs/canvas';
import { fromNodeHeaders } from 'better-auth/node';
import sharp from 'sharp';
import {
  type BoardRow,
  type ImageRow,
  boardForAliasing,
  boardForCreating,
  boardForDeleting,
  boardForManagingAllowlist,
  boardForUploading,
  boardForViewing,
  boardsForListing,
  imageForDeleting,
  imageForViewing,
} from '../access/index.ts';
import { allowlistMembersOf, allowlistOf } from '../access/reads.ts';
import { auth } from '../auth.ts';
import { pool } from '../db/pool.ts';
import { env } from '../env.ts';
import { recordActivity } from '../groups/activity.ts';
import {
  type Ctx,
  RequestBodyTooLargeError,
  type Router,
  json,
  param,
  readJsonBody,
  requireAuth,
  toWebRequest,
} from '../http.ts';
import { checkLimit, tooManyRequests } from '../limits.ts';
import { arrangementOf } from '../meaning/arrangement.ts';
import { duplicatesOf } from '../meaning/duplicates.ts';
import { suggestLabels, suggestRegionLabels } from '../meaning/labels.ts';
import { searchText, similarTo } from '../meaning/search.ts';
import { duplicateGroups } from '../meaning/sweep.ts';
import { recordTileCache } from '../metrics.ts';
import { presignedGetUrl, storageFromEnv } from '../storage/index.ts';
import { Semaphore } from '../util/semaphore.ts';
import { retryFailed, schedule } from '../worker/schedule.ts';
import { changeBoard } from './change.ts';
import { COPY_MAX, type CopySkip, examineCopies } from './copy.ts';
import { extractRegion, parseFraction } from './extract.ts';
import { type FilterClause, FilterRefused } from './filter.ts';
import { FIND_WINDOW_MAX, findRanks } from './find.ts';
import {
  ImportRefused,
  folderImport,
  resumeFolderImport,
  startFolderImport,
} from './folder-import.ts';
import { type Examined, examine, storeAll } from './intake.ts';
import { withPage } from './ladder.ts';
import { metadataOf } from './metadata.ts';
import { originalKey, pngPreviewKey, previewKey, sourceKey } from './paths.ts';
import { isProperties } from './properties.ts';
import { propertyKeysOf } from './property-keys.ts';
import {
  type Build,
  buildOf,
  ensureRank,
  forceRebuildRank,
  imageIdsInRankBand,
  imageIdsInRankRange,
  orderToken,
  rankOf,
  slotsInRankOrder,
} from './ranks.ts';
import { removeBoard, removeImage } from './removal.ts';
import { sectionsFor } from './sections.ts';
import { sendZip } from './send-zip.ts';
import { tileFor } from './tiles.ts';
import { detectImageType } from './validate.ts';
import {
  aliasesOf,
  deleteAlias,
  putAlias,
  vocabularyOf,
} from './vocabulary.ts';
import { uniqueNames } from './zip.ts';

const SELECTION_CAP = IDS_CAP;
const DOWNLOAD_MAX_FILES = 500;
const DOWNLOAD_MAX_BYTES = 2e9;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const PREVIEW_MAX_SIDE = 1024;
const PREVIEW_LADDER_SIZE = 128;

// docs/measurements/phase-5.md "After the leftovers", problem 1, lead
// review round 2's site audit: both preview functions below used to call
// `createCanvas` per request. Each result is cached permanently
// (`originalPreview` to `previewKey`/disk; `ladderPreview`'s own caller,
// the /images/:id/preview route, doesn't cache it — a synthetic board with
// no originals, like every board this whole task measured against, calls
// it on EVERY request for such an image), so this was a slower-growing
// leak than the tile/ladder ones (bounded by distinct images previewed,
// not by request volume, for `originalPreview`) but the same defect class.
//
// `originalPreview` now scales with libvips and needs no canvas.
// `ladderPreview`'s output is always exactly PREVIEW_LADDER_SIZE square, so
// its pool is the same shape as ladder.ts's page pool. Both are gated by a
// semaphore, same invariant as ladder.ts/tiles.ts: canvases ever created <=
// concurrency limit, not bounded by a capped free list.
const PREVIEW_CONCURRENCY = 8;
const previewSemaphore = new Semaphore(PREVIEW_CONCURRENCY);
const ladderPreviewPool: Canvas[] = [];

/** `GET /images/:id/preview`'s first choice: the original, scaled to at
 * most `PREVIEW_MAX_SIDE` on its longer side, encoded once and cached at
 * `previewKey` — a scaled decode is not cheap enough to redo per request
 * on a large original. Returns null when there is no original to read
 * (never throws for that; a genuinely corrupt file still throws, and the
 * caller falls back to the ladder). */
async function originalPreview(
  boardId: string,
  sha256: string,
): Promise<Buffer | null> {
  const storage = storageFromEnv();
  const cachedKey = previewKey(boardId, sha256);
  const cached = await storage.get(cachedKey);
  if (cached) return Buffer.from(cached);
  const original = await storage.get(originalKey(boardId, sha256));
  if (!original) return null;
  // libvips, not @napi-rs/canvas: that library's decoder rejects some
  // valid images (ladder.ts#decodePage), and a JPEG shrinks while decoding.
  return previewSemaphore.run(async () => {
    const buf = await sharp(Buffer.from(original), {
      limitInputPixels: env.UPLOAD_MAX_PIXELS,
    })
      .rotate()
      .resize(PREVIEW_MAX_SIDE, PREVIEW_MAX_SIDE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      // A photo's preview is about a tenth of the PNG it was until
      // 2026-12-24. 90, not less: coloured small text and thin lines are
      // what lossy WebP blurs first. The original is what is evidence;
      // nothing reads a preview's pixels as data.
      // effort 2: about 30 ms less CPU a photograph than the default 4, for
      // 1 % more bytes (5 % on a screenshot).
      .webp({ quality: 90, effort: 2 })
      .toBuffer();
    await storage.put(cachedKey, buf, 'image/webp');
    await storage.delete(pngPreviewKey(boardId, sha256)).catch(() => {});
    return buf;
  });
}

/** The picture a sheet shows (GET /images/:id/preview): the original
 * scaled, else its ladder cell; null when neither can be read. Also what a
 * published report's link serves (reports/routes.ts), so a reader outside
 * the group sees exactly the pixels a member does. */
export async function previewOf(image: {
  board_id: string;
  sha256: string;
  slot: number;
}): Promise<Buffer | null> {
  try {
    const buf = await originalPreview(image.board_id, image.sha256);
    if (buf) return buf;
  } catch {
    // an unreadable/corrupt original — fall through to the ladder
  }
  try {
    return await ladderPreview(image.board_id, image.slot);
  } catch {
    return null;
  }
}

/** The type of a picture this server drew: previews and tiles are WebP,
 * ladder cells and older files PNG. */
export function pictureType(picture: Buffer): string {
  return `image/${detectImageType(picture) ?? 'png'}`;
}

/** The fallback when the original is gone (CONTEXT.md "Missing" — the
 * synthetic million-image board's own shape: ladder pages painted at
 * upload, no original ever kept): this image's S=128 ladder cell, cropped
 * out of its resident page. `withPage` never throws for a missing page
 * file (paints the `#222` background instead — boards/ladder.ts), so this
 * is cheap and always produces something for any real slot. */
async function ladderPreview(boardId: string, slot: number): Promise<Buffer> {
  const { page, x, y } = ladderAddress(slot, PREVIEW_LADDER_SIZE);
  return previewSemaphore.run(() =>
    withPage(boardId, PREVIEW_LADDER_SIZE, page, (pageCanvas) => {
      const canvas =
        ladderPreviewPool.pop() ??
        createCanvas(PREVIEW_LADDER_SIZE, PREVIEW_LADDER_SIZE);
      try {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, PREVIEW_LADDER_SIZE, PREVIEW_LADDER_SIZE);
        ctx.drawImage(
          pageCanvas,
          x,
          y,
          PREVIEW_LADDER_SIZE,
          PREVIEW_LADDER_SIZE,
          0,
          0,
          PREVIEW_LADDER_SIZE,
          PREVIEW_LADDER_SIZE,
        );
        return canvas.encodeSync('png');
      } finally {
        ladderPreviewPool.push(canvas);
      }
    }),
  );
}

/** A role string from `member`/`teamMember` joins can be comma-joined
 * (better-auth's `parseRoles`) — same parse access/index.ts#isOwnerOrAdmin
 * does, duplicated here because this is a display-layer decision over
 * already-read rows, not a membership read (access/reads.ts already did
 * that part) — see .claude/rules/access-one-function-per-intent.md. */
function hasManagerRole(role: string): boolean {
  const roles = role.split(',').map((r) => r.trim());
  return roles.includes('owner') || roles.includes('admin');
}

// Phase 3 section 5 (docs/phases/3-groups.md): GET /groups/:id/boards'
// sheetCount/lastActivity, one query for every listed board rather than one
// per board — same "boardsForListing is one query" discipline as the access
// function itself (.claude/rules/access-one-function-per-intent.md).
type BoardStats = { sheetCount: number; lastActivity: string | null };
async function statsForBoards(
  boardIds: string[],
): Promise<Map<string, BoardStats>> {
  if (boardIds.length === 0) return new Map();
  const { rows } = await pool.query(
    `SELECT s.board_id, COUNT(*) AS sheet_count, MAX(ss.saved_at) AS last_activity
     FROM sheets s LEFT JOIN sheet_snapshots ss ON ss.sheet_id = s.id
     WHERE s.board_id = ANY($1::uuid[])
     GROUP BY s.board_id`,
    [boardIds],
  );
  return new Map(
    rows.map((r) => [
      r.board_id,
      {
        sheetCount: Number(r.sheet_count),
        lastActivity: r.last_activity ? r.last_activity.toISOString() : null,
      },
    ]),
  );
}

/** Up to three pictures to show for each board: those of its newest six
 * that are painted and still there. Read from the upload index, not from
 * a rank order: a group page is not somebody using each board's sort, and
 * must not build it or keep it warm. No NULLS LAST, which the index
 * cannot serve. */
async function newestPictures(
  boardIds: string[],
): Promise<Map<string, string[]>> {
  if (boardIds.length === 0) return new Map();
  const { rows } = await pool.query<{ board_id: string; ids: string[] }>(
    `SELECT b.id AS board_id, array_agg(n.id ORDER BY n.uploaded_at DESC, n.slot) AS ids
     FROM unnest($1::uuid[]) AS b(id)
     CROSS JOIN LATERAL (
       SELECT id, uploaded_at, slot, status, missing FROM images
       WHERE board_id = b.id ORDER BY uploaded_at DESC, slot LIMIT 6
     ) n
     WHERE n.status = 'ready' AND NOT n.missing
     GROUP BY b.id`,
    [boardIds],
  );
  return new Map(rows.map((r) => [r.board_id, r.ids.slice(0, 3)]));
}

function toBoardSummary(b: BoardRow, stats: BoardStats): BoardSummary {
  return {
    id: b.id,
    name: b.name,
    open: b.open,
    imageCount: b.image_count,
    groupId: b.org_id,
    sheetCount: stats.sheetCount,
    lastActivity: stats.lastActivity,
  };
}

/** What toBoardImage reads. Not `*`: a row also holds the whole EXIF
 * record and the search text, which no list of images shows. */
const BOARD_IMAGE_COLUMNS = `id, slot, name, width, height, uploaded_at,
  properties, missing, status, error, source_sha256, source_format, source_bytes`;

type BoardImageRow = Pick<
  ImageRow,
  | 'id'
  | 'slot'
  | 'name'
  | 'width'
  | 'height'
  | 'uploaded_at'
  | 'properties'
  | 'missing'
  | 'status'
  | 'error'
  | 'source_sha256'
  | 'source_format'
  | 'source_bytes'
>;

function toBoardImage(i: BoardImageRow): BoardImage {
  return {
    id: i.id,
    slot: i.slot,
    name: i.name,
    width: i.width,
    height: i.height,
    uploadedAt: i.uploaded_at.toISOString(),
    properties: i.properties as BoardImage['properties'],
    missing: i.missing,
    status: i.status,
    error: i.error,
    ...(i.source_sha256 && i.source_format
      ? {
          source: {
            format: i.source_format,
            bytes: Number(i.source_bytes ?? 0),
          },
        }
      : {}),
  };
}

async function sortableKeysFor(
  boardId: string,
  arrangement: { embedded: number; placed: number } | null,
): Promise<SortableKey[]> {
  const keys: SortableKey[] = [
    { key: 'name', label: 'Name' },
    { key: 'uploaded_at', label: 'Uploaded' },
  ];
  // Roadmap item 6: offered once the board has embeddings. A board
  // embedded before arrangements existed has no positions: queue one.
  if (arrangement && arrangement.embedded > 0) {
    keys.push({ key: 'meaning', label: 'Meaning' });
    // `soon`, never `settle`: a read must not postpone the job it queues,
    // or a board polled every 3 s is never arranged.
    if (arrangement.placed === 0)
      await schedule('arrange', { boardId }, 'soon');
  }
  keys.push(...(await propertyKeysOf(boardId)));
  return keys;
}

function parseSortOrDefault(id: string | null): Sort {
  if (!id) return { key: 'uploaded_at', dir: 'desc' };
  const parsed = parseSortId(id);
  return parsed ?? { key: 'uploaded_at', dir: 'desc' };
}

/** Roadmap C3: every answer in ranks names the order build it used, as
 * the token a tile URL carries (`?v=`). A client that sees a token change
 * refetches what it holds in ranks; the tiles follow by URL. */
function sayOrder(res: ServerResponse, build: Build): void {
  res.setHeader('X-Order-Version', build.token);
}

/** A picture a browser may keep for five minutes — also how long one it
 * holds outlives the reader's access — and then ask about again without
 * being sent it again. The tag is of the BYTES, not the image's sha256:
 * one sha256 has more than one preview over time (a ladder cell, then the
 * real one), and the worker may cap an original in place. */
function sendPicture(ctx: Ctx, bytes: Buffer, type: string): void {
  const tag = `"${createHash('sha256').update(bytes).digest('base64url').slice(0, 27)}"`;
  const headers = { 'Cache-Control': 'private, max-age=300', ETag: tag };
  // A proxy that compresses marks the tag weak; it is the same picture.
  if (ctx.req.headers['if-none-match']?.replace(/^W\//, '') === tag) {
    ctx.res.writeHead(304, headers);
    ctx.res.end();
    return;
  }
  ctx.res.writeHead(200, { ...headers, 'Content-Type': type });
  ctx.res.end(bytes);
}

/** Exactly those images, in the order asked, each with its rank. */
async function imagesByIds(
  ctx: Ctx,
  boardId: string,
  sort: Sort,
  wanted: string[],
): Promise<ListBoardImagesByIdsResponse> {
  const build = await buildOf(boardId, sort);
  sayOrder(ctx.res, build);
  const { rows } = await pool.query(
    `SELECT ${BOARD_IMAGE_COLUMNS} FROM images
     WHERE board_id = $1 AND id = ANY($2::uuid[])`,
    [boardId, wanted],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const images: BoardImageWithRank[] = wanted
    .map((id) => byId.get(id))
    .filter((r): r is NonNullable<typeof r> => !!r)
    .map((r) => {
      // Uploaded after this build: not on the map yet, so no rank.
      const rank = rankOf(build.order, r.slot);
      return { ...toBoardImage(r), rank: rank < 0 ? undefined : rank };
    });
  return { images };
}

export function registerBoardRoutes(router: Router) {
  router.get('/groups/:id/boards', async (ctx) => {
    const userId = requireAuth(ctx);
    const boards = await boardsForListing(userId, param(ctx, 'id'));
    const ids = boards.map((b) => b.id);
    const [stats, previews] = await Promise.all([
      statsForBoards(ids),
      ctx.url.searchParams.get('previews') === '1' ? newestPictures(ids) : null,
    ]);
    const response: ListBoardsResponse = boards.map((b) => ({
      ...toBoardSummary(
        b,
        stats.get(b.id) ?? { sheetCount: 0, lastActivity: null },
      ),
      ...(previews ? { previewImageIds: previews.get(b.id) ?? [] } : {}),
    }));
    json(ctx.res, 200, response);
  });

  router.post('/groups/:id/boards', async (ctx) => {
    const userId = requireAuth(ctx);
    const orgId = param(ctx, 'id');
    await boardForCreating(userId, orgId);
    const body = (await readJsonBody(ctx.req)) as CreateBoardRequest;

    let teamId: string | null = null;
    if (!body.open) {
      const team = await auth.api.createTeam({
        body: {
          name: `allowlist-${body.name}-${Date.now()}`,
          organizationId: orgId,
        },
        headers: fromNodeHeaders(ctx.req.headers),
      });
      teamId = team?.id;
      await auth.api.addTeamMember({
        body: { teamId, userId, organizationId: orgId },
        headers: fromNodeHeaders(ctx.req.headers),
      });
    }

    const { rows } = await pool.query(
      `INSERT INTO boards (org_id, name, open, team_id, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [orgId, body.name, !!body.open, teamId, userId],
    );
    const boardId: string = rows[0].id;

    // docs/phases/6-product.md "Group activity feed": "board created" —
    // best-effort, never fails board creation itself.
    try {
      await recordActivity(orgId, boardId, 'board_created', userId, {
        boardName: body.name,
      });
    } catch {
      // best-effort — the board is already committed regardless.
    }

    const response: CreateBoardResponse = { id: boardId };
    json(ctx.res, 200, response);
  });

  router.get('/boards/:id', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const board = await boardForViewing(userId, boardId);
    const arrangement = env.EMBEDDINGS ? await arrangementOf(boardId) : null;
    const sortableKeys = await sortableKeysFor(boardId, arrangement);
    const response: GetBoardResponse = {
      id: board.id,
      name: board.name,
      open: board.open,
      imageCount: board.image_count,
      defaultSort: board.default_sort,
      sortableKeys,
      groupId: board.org_id,
      ...(arrangement
        ? { meaningUnplaced: arrangement.embedded - arrangement.placed }
        : {}),
    };
    json(ctx.res, 200, response);
  });

  // PATCH /boards/:id {name} (docs/phases/3-groups.md section 4) beside the
  // pre-existing {defaultSort} — branched on which field the body carries,
  // same route either way. Both are gated under boardForDeleting (creator
  // or org owner/admin): the doc groups rename with delete under that one
  // intent, and boardForDeleting is boardForManagingAllowlist's own
  // predicate (see access/index.ts), so this is not a behaviour change for
  // the pre-existing defaultSort path.
  router.patch('/boards/:id', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForDeleting(userId, boardId);
    const body = (await readJsonBody(ctx.req)) as UpdateBoardRequest &
      RenameBoardRequest;
    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name) return json(ctx.res, 400, { error: 'name required' });
      await pool.query('UPDATE boards SET name = $1 WHERE id = $2', [
        name,
        boardId,
      ]);
      const response: RenameBoardResponse = { name };
      return json(ctx.res, 200, response);
    }
    if (body.defaultSort !== undefined) {
      if (!parseSortId(body.defaultSort)) {
        return json(ctx.res, 400, { error: 'bad sort id' });
      }
      await pool.query('UPDATE boards SET default_sort = $1 WHERE id = $2', [
        body.defaultSort,
        boardId,
      ]);
      const response: UpdateBoardResponse = { defaultSort: body.defaultSort };
      return json(ctx.res, 200, response);
    }
    json(ctx.res, 400, { error: 'nothing to update' });
  });

  // DELETE /boards/:id (docs/phases/3-groups.md section 4): removal.ts
  // takes the rows, the files and the group's bytes; the private board's
  // team is removed here, best-effort, because it needs the session.
  router.del('/boards/:id', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const board = await boardForDeleting(userId, boardId);

    await removeBoard(boardId);

    // The plugin refuses to remove an organization's LAST team
    // (UNABLE_TO_REMOVE_LAST_TEAM, crud-team.mjs) unless
    // `teams.allowRemovingAllTeams` is set — it isn't (auth.ts, out of this
    // task's file scope). With `teams.defaultTeam` off, a group with
    // exactly one private board has exactly one team, so deleting that
    // board's only private board hits this every time. The board row is
    // already gone at this point either way, so a team the plugin won't let
    // us remove is left orphaned rather than failing the whole delete —
    // harmless, since every read here reaches a team only through a board's
    // own team_id (access/index.ts, access/reads.ts), and a deleted board
    // has none.
    if (board.team_id) {
      try {
        await auth.api.removeTeam({
          body: { teamId: board.team_id, organizationId: board.org_id },
          headers: fromNodeHeaders(ctx.req.headers),
        });
      } catch {
        // orphaned team, see above — not reported to the caller.
      }
    }

    json(ctx.res, 200, {});
  });

  // GET /boards/:id/footprint (docs/phases/3-groups.md section 4): the
  // delete confirmation's counts, under the same intent as the delete
  // itself.
  router.get('/boards/:id/footprint', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForDeleting(userId, boardId);
    const { rows } = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM images WHERE board_id = $1) AS images,
         (SELECT COUNT(*) FROM sheets WHERE board_id = $1) AS sheets,
         (SELECT COUNT(*) FROM regions WHERE sheet_id IN (SELECT id FROM sheets WHERE board_id = $1)) AS regions,
         (SELECT COUNT(*) FROM edges WHERE sheet_id IN (SELECT id FROM sheets WHERE board_id = $1)) AS edges`,
      [boardId],
    );
    const r = rows[0];
    const response: BoardFootprint = {
      images: Number(r.images),
      sheets: Number(r.sheets),
      regions: Number(r.regions),
      edges: Number(r.edges),
    };
    json(ctx.res, 200, response);
  });

  // GET /boards/:id/allowlist (docs/phases/3-groups.md section 3): full
  // member rows for the board's allowlist, under boardForViewing — any
  // viewer of the board may see who is on it; boardForManagingAllowlist
  // still gates add/remove below.
  router.get('/boards/:id/allowlist', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const board = await boardForViewing(userId, boardId);
    const members = board.team_id
      ? await allowlistMembersOf(board.team_id, board.org_id)
      : [];
    const response: GetBoardAllowlistResponse = {
      groupId: board.org_id,
      members: members.map((m) => ({ ...m, role: m.role as Role })),
    };
    json(ctx.res, 200, response);
  });

  router.post('/boards/:id/allowlist', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const board = await boardForManagingAllowlist(userId, boardId);
    if (!board.team_id)
      return json(ctx.res, 400, { error: 'board has no allowlist' });
    const body = (await readJsonBody(ctx.req)) as AllowlistRequest;
    await auth.api.addTeamMember({
      body: {
        teamId: board.team_id,
        userId: body.userId,
        organizationId: board.org_id,
      },
      headers: fromNodeHeaders(ctx.req.headers),
    });
    const response: AllowlistResponse = await allowlistOf(board.team_id);
    json(ctx.res, 200, response);
  });

  router.del('/boards/:id/allowlist/:userId', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const targetUserId = param(ctx, 'userId');
    const board = await boardForManagingAllowlist(userId, boardId);
    if (!board.team_id)
      return json(ctx.res, 400, { error: 'board has no allowlist' });
    // docs/phases/3-groups.md section 3: the creator may remove themself
    // only if another allowlisted user can still manage the board (is
    // owner/admin of the group) — otherwise the board is left with nobody
    // able to reach boardForManagingAllowlist on it at all.
    if (targetUserId === board.created_by) {
      const others = await allowlistMembersOf(board.team_id, board.org_id);
      const hasManager = others.some(
        (m) => m.userId !== targetUserId && hasManagerRole(m.role),
      );
      if (!hasManager) {
        return json(ctx.res, 400, {
          reason: 'the board would have no manager left on its allowlist',
        });
      }
    }
    await auth.api.removeTeamMember({
      body: {
        teamId: board.team_id,
        userId: targetUserId,
        organizationId: board.org_id,
      },
      headers: fromNodeHeaders(ctx.req.headers),
    });
    const response: AllowlistResponse = await allowlistOf(board.team_id);
    json(ctx.res, 200, response);
  });

  // POST /boards/:id/images/copy {fromBoardId, imageIds}: pictures of a
  // board the viewer can see become images of this one (copy.ts): names,
  // properties and kept camera sources, never claims. Answers like an
  // upload: 202 with the new images, plus what was skipped and why; the
  // quota's 413 names what was stored before it.
  router.post('/boards/:id/images/copy', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForUploading(userId, boardId);
    const body = (await readJsonBody(ctx.req)) as {
      fromBoardId?: unknown;
      imageIds?: unknown;
    };
    const ids = body.imageIds;
    if (
      typeof body.fromBoardId !== 'string' ||
      !Array.isArray(ids) ||
      ids.length === 0 ||
      !ids.every((id) => typeof id === 'string')
    ) {
      return json(ctx.res, 400, {
        error: 'fromBoardId and a list of imageIds are required',
      });
    }
    if (ids.length > COPY_MAX) {
      return json(ctx.res, 413, {
        error: `copy at most ${COPY_MAX} images at once`,
      });
    }
    await boardForViewing(userId, body.fromBoardId);
    const limit = checkLimit('upload', userId, ids.length);
    if (!limit.allowed) {
      return tooManyRequests(ctx.res, 'upload', limit.retryAfter);
    }
    const skipped: CopySkip[] = [];
    const { images, full } = await storeAll(
      boardId,
      userId,
      examineCopies(body.fromBoardId, boardId, ids as string[], skipped),
    );
    if (full) return json(ctx.res, 413, full);
    const response: CopyImagesResponse = { images, skipped };
    return json(ctx.res, 202, response);
  });

  // GET /boards/:id/images/download?ids=a,b,... or ?selection=1: those
  // images' originals as one zip, stored as they are. `selection=1` takes
  // the caller's stored selection (board_selections): a few hundred ids do
  // not fit in a URL (501 of them: 431 from the HTTP server), and a link
  // keeps the browser's own download. Checked before the first byte is
  // sent, because an error cannot follow a started download: at most
  // DOWNLOAD_MAX_FILES files and DOWNLOAD_MAX_BYTES, else 413 with both.
  router.get('/boards/:id/images/download', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const board = await boardForViewing(userId, boardId);
    let ids = (ctx.url.searchParams.get('ids') ?? '')
      .split(',')
      .filter(Boolean);
    if (ctx.url.searchParams.get('selection') === '1') {
      const { rows: selected } = await pool.query(
        'SELECT image_ids FROM board_selections WHERE user_id = $1 AND board_id = $2',
        [userId, boardId],
      );
      ids = (selected[0]?.image_ids as string[] | undefined) ?? [];
    }
    if (ids.length === 0) {
      return json(ctx.res, 400, {
        error: 'ids, or selection=1 with a selection, is required',
      });
    }
    const refuse = () =>
      json(ctx.res, 413, {
        error: 'too many images or bytes for one download',
        reason: 'download',
        maxFiles: DOWNLOAD_MAX_FILES,
        maxBytes: DOWNLOAD_MAX_BYTES,
      });
    if (ids.length > DOWNLOAD_MAX_FILES) return refuse();
    const { rows } = await pool.query(
      `SELECT id, name, sha256, bytes FROM images
       WHERE board_id = $1 AND id = ANY($2::uuid[]) AND NOT missing`,
      [boardId, ids],
    );
    const known = rows.reduce((sum, r) => sum + Number(r.bytes ?? 0), 0);
    if (known > DOWNLOAD_MAX_BYTES) return refuse();
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    const chosen = ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    const names = uniqueNames(chosen.map((r) => r.name as string));
    const file = `${board.name.replace(/[^\p{L}\p{N} ._-]/gu, '') || 'images'}.zip`;
    const storage = storageFromEnv();
    await sendZip(ctx, file, async (add) => {
      for (const [i, row] of chosen.entries()) {
        const bytes = await storage.get(originalKey(boardId, row.sha256));
        if (bytes) await add(names[i] as string, bytes);
      }
    });
  });

  router.post('/boards/:id/images', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    const board = await boardForUploading(userId, boardId);

    let form: Awaited<ReturnType<Request['formData']>>;
    try {
      const webReq = await toWebRequest(ctx.req);
      form = await webReq.formData();
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return json(ctx.res, 413, {
          error: `multipart request exceeds ${env.UPLOAD_BATCH_MAX_MB}MB limit`,
        });
      }
      throw error;
    }
    const files: File[] = [];
    for (const entry of form.getAll('files')) {
      if (typeof entry !== 'string') files.push(entry);
    }
    if (files.length === 0) {
      return json(ctx.res, 400, { error: 'no files' });
    }
    if (files.length > 100) {
      return json(ctx.res, 413, {
        error: 'a batch may contain at most 100 files',
      });
    }

    // Phase 5 section 2 (docs/phases/5-hardening.md "Abuse limits"): the
    // bucket is charged for the whole batch at once (one request with 50
    // files is 50 uploads, not one) — checked before touching any file's
    // bytes, so an over-limit caller pays for parsing the multipart body
    // but nothing past it.
    const limit = checkLimit('upload', userId, files.length);
    if (!limit.allowed) {
      return tooManyRequests(ctx.res, 'upload', limit.retryAfter);
    }

    // One JSON field "properties": an array of per-file property objects,
    // same order as "files". Optional; a plain upload has none, and the
    // simplest way to set them is PATCH /images/:id afterwards (seed.ts
    // does this — see server/README.md).
    let propsArray: Record<string, unknown>[] = [];
    const propsField = form.get('properties');
    if (typeof propsField === 'string') {
      try {
        const parsed = JSON.parse(propsField);
        if (!Array.isArray(parsed) || parsed.length !== files.length) {
          return json(ctx.res, 400, {
            error: 'properties must be one valid object per file',
          });
        }
        propsArray = parsed;
      } catch {
        return json(ctx.res, 400, { error: 'properties must be valid JSON' });
      }
    }

    // Every file is examined (intake.ts) BEFORE any of them is stored or
    // enqueued: one bad file in a batch refuses the whole request instead
    // of leaving a partial upload the client has to reconcile.
    const examined: Examined[] = [];
    for (const [i, file] of files.entries()) {
      const result = await examine(boardId, {
        name: file.name || `upload-${Date.now()}`,
        bytes: new Uint8Array(await file.arrayBuffer()),
        properties: propsArray[i] ?? {},
      });
      if (!result.ok) {
        return json(ctx.res, result.status, {
          error: result.reason,
          file: file.name || null,
        });
      }
      examined.push(result);
    }

    // The group's storage can fill partway: the files stored before it
    // stay, and the 413 names them, in order, so the upload queue can mark
    // exactly those rows as landed.
    const stored = await storeAll(boardId, userId, examined);
    if (stored.full) return json(ctx.res, 413, stored.full);
    const out: UploadImagesResponse = stored.images;
    const ids = out.map((image) => image.id);

    // docs/phases/6-product.md "Group activity feed": "images uploaded" —
    // ONE row per request (batched: "Micah uploaded 40 images", never one
    // row per file — design.md §4.3's own guestbook copy), best-effort.
    if (ids.length > 0) {
      try {
        await recordActivity(board.org_id, boardId, 'images_uploaded', userId, {
          count: ids.length,
        });
      } catch {
        // best-effort — the images are already committed regardless.
      }
    }

    // docs/phases/1-map.md: the multipart route waits (up to 10s) for the
    // images it just enqueued to leave `pending`, so a caller that uploads
    // and immediately requests a tile sees them painted (e2e scenario 3).
    // `?wait=0` skips this and returns the `pending` rows straight away.
    // tus uploads (boards/tus.ts) never wait — see server/README.md.
    const wait = ctx.url.searchParams.get('wait') !== '0';
    if (wait && ids.length > 0) {
      const deadline = Date.now() + 10_000;
      let statuses = new Map<string, string>();
      for (;;) {
        const { rows } = await pool.query(
          'SELECT id, status FROM images WHERE id = ANY($1::uuid[])',
          [ids],
        );
        statuses = new Map(rows.map((r) => [r.id, r.status]));
        const settled = ids.every((id) => statuses.get(id) !== 'pending');
        if (settled || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const item of out) {
        const s = statuses.get(item.id);
        if (s === 'ready' || s === 'pending' || s === 'failed') {
          item.status = s;
        }
      }
    }

    json(ctx.res, 202, out);
  });

  router.post('/boards/:id/images/status', async (ctx) => {
    const boardId = param(ctx, 'id');
    await boardForViewing(requireAuth(ctx), boardId);
    const body = await readJsonBody(ctx.req);
    const ids =
      body && typeof body === 'object' && 'ids' in body ? body.ids : undefined;
    if (
      !Array.isArray(ids) ||
      ids.length > 500 ||
      !ids.every((id) => typeof id === 'string' && UUID_RE.test(id))
    ) {
      return json(ctx.res, 400, {
        reason: 'ids must contain at most 500 image UUIDs',
      });
    }
    const { rows } = await pool.query<
      UploadImageStatusesResponse['images'][number]
    >(
      'SELECT id, status, error FROM images WHERE board_id = $1 AND id = ANY($2::uuid[])',
      [boardId, ids],
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    const response: UploadImageStatusesResponse = {
      images: ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      }),
    };
    json(ctx.res, 200, response);
  });

  // The ids in the body: as `ids=` in the URL, a selection past about 435
  // pictures was refused with a 431 and the page showed none selected.
  router.post('/boards/:id/images/by-ids', async (ctx) => {
    const boardId = param(ctx, 'id');
    await boardForViewing(requireAuth(ctx), boardId);
    const body = (await readJsonBody(
      ctx.req,
    )) as Partial<BoardImagesByIdsRequest>;
    const ids = body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length > IDS_CAP ||
      !ids.every((id) => typeof id === 'string' && UUID_RE.test(id))
    ) {
      return json(ctx.res, 400, {
        reason: `ids must contain at most ${IDS_CAP} image UUIDs`,
      });
    }
    const sort = parseSortOrDefault(
      typeof body.sort === 'string' ? body.sort : null,
    );
    json(ctx.res, 200, await imagesByIds(ctx, boardId, sort, ids));
  });

  router.get('/boards/:id/images', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const sort = parseSortOrDefault(ctx.url.searchParams.get('sort'));

    // Phase 2 section 4 (docs/phases/2-sheet.md): `ids=<comma-separated
    // image ids>` answers with exactly those images, order preserved, each
    // carrying its RANK under `sort` (via ensureRank first) — not on the
    // real server before this phase (web/src/lib/api.ts's own TODO on
    // getBoardImagesByIds); `from`/`count` are ignored when `ids` is given,
    // same as the dev stub.
    const idsParam = ctx.url.searchParams.get('ids');
    if (idsParam !== null) {
      const wanted = idsParam.split(',').filter(Boolean);
      if (wanted.length === 0) {
        const response: ListBoardImagesByIdsResponse = { images: [] };
        return json(ctx.res, 200, response);
      }
      return json(ctx.res, 200, await imagesByIds(ctx, boardId, sort, wanted));
    }

    const from = Number(ctx.url.searchParams.get('from') ?? '0');
    const count = Math.min(
      Number(ctx.url.searchParams.get('count') ?? '50'),
      500,
    );
    const build = await buildOf(boardId, sort);
    sayOrder(ctx.res, build);
    const slots = slotsInRankOrder(build, from, count);
    const { rows } =
      slots.length === 0
        ? { rows: [] }
        : await pool.query(
            `SELECT ${BOARD_IMAGE_COLUMNS} FROM images
             WHERE board_id = $1 AND slot = ANY($2::int[])`,
            [boardId, slots],
          );
    const bySlot = new Map(rows.map((r) => [r.slot, r]));
    const images = slots
      .map((slot) => bySlot.get(slot))
      .filter((r): r is NonNullable<typeof r> => !!r)
      .map(toBoardImage);
    const response: ListBoardImagesResponse = { images };
    json(ctx.res, 200, response);
  });

  // GET /boards/:id/vocabulary (CONTEXT.md "Vocabulary"): every label and
  // relation the board's sheets use, folded onto canonical terms, with the
  // aliases. What every label and relation field suggests from.
  router.get('/boards/:id/vocabulary', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const response: GetBoardVocabularyResponse = await vocabularyOf(boardId);
    json(ctx.res, 200, response);
  });

  // PUT /boards/:id/aliases {kind, term, canonical}: `term` now means
  // `canonical` everywhere claims are read. No scene changes.
  router.put('/boards/:id/aliases', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForAliasing(userId, boardId);
    const body = (await readJsonBody(ctx.req)) as Partial<PutAliasRequest>;
    const kind = body.kind;
    const term = typeof body.term === 'string' ? body.term.trim() : '';
    const canonical =
      typeof body.canonical === 'string' ? body.canonical.trim() : '';
    if (kind !== 'label' && kind !== 'relation') {
      return json(ctx.res, 400, { error: 'kind must be label or relation' });
    }
    if (!term || !canonical || term.length > 200 || canonical.length > 200) {
      return json(ctx.res, 400, {
        error: 'term and canonical must be 1 to 200 characters',
      });
    }
    if (!(await putAlias(boardId, kind, term, canonical, userId))) {
      return json(ctx.res, 400, { error: 'a term cannot mean itself' });
    }
    const response: AliasesResponse = await aliasesOf(boardId);
    json(ctx.res, 200, response);
  });

  // DELETE /boards/:id/aliases/:kind/:term: the term means itself again.
  router.del('/boards/:id/aliases/:kind/:term', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForAliasing(userId, boardId);
    const kind = param(ctx, 'kind');
    if (kind !== 'label' && kind !== 'relation') {
      return json(ctx.res, 400, { error: 'kind must be label or relation' });
    }
    await deleteAlias(boardId, kind, param(ctx, 'term'));
    const response: AliasesResponse = await aliasesOf(boardId);
    json(ctx.res, 200, response);
  });

  router.get('/images/:id', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    const response: GetImageResponse = {
      ...toBoardImage(image),
      boardId: image.board_id,
    };
    json(ctx.res, 200, response);
  });

  // GET /images/:id/metadata (CONTEXT.md "File metadata"): the file's own
  // facts and everything it carries, read on first ask (metadata.ts).
  router.get('/images/:id/metadata', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    const { rows } = await pool.query<{ name: string | null }>(
      'SELECT name FROM "user" WHERE id = $1',
      [image.uploaded_by],
    );
    const response: ImageMetadata = await metadataOf({
      ...image,
      uploaded_by_name: rows[0]?.name ?? null,
    });
    json(ctx.res, 200, response);
  });

  // docs/phases/4-deploy.md section 2: with STORAGE=s3, a 302 to a 5-minute
  // presigned URL, so the original's bytes never pass through the server —
  // this route only ever proves the caller may see the image (imageForViewing)
  // and then hands out (or serves) the object. `private, max-age=300` either
  // way, matching the presigned URL's own lifetime under s3.
  router.get('/images/:id/original', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    const key = originalKey(image.board_id, image.sha256);

    const presigned = await presignedGetUrl(key, 300);
    if (presigned) {
      ctx.res.writeHead(302, {
        Location: presigned,
        'Cache-Control': 'private, max-age=300',
      });
      ctx.res.end();
      return;
    }

    const buf = await storageFromEnv().get(key);
    if (!buf) return json(ctx.res, 404, { error: 'original missing' });
    // The type the bytes are; this said image/png for every original.
    const type = detectImageType(buf) ?? 'png';
    sendPicture(ctx, Buffer.from(buf), `image/${type}`);
  });

  // GET /images/:id/source: the phone or camera file intake made this
  // image's JPEG from (CONTEXT.md "Camera file"), as it came in. 404 for
  // an image that has none.
  router.get('/images/:id/source', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    if (!image.source_sha256 || !image.source_format) {
      return json(ctx.res, 404, { error: 'this image has no source file' });
    }
    const buf = await storageFromEnv().get(
      sourceKey(image.board_id, image.source_sha256),
    );
    if (!buf) return json(ctx.res, 404, { error: 'source missing' });
    const base = image.name.replace(/\.[^.]*$/, '') || 'source';
    const file = `${base}.${image.source_format.toLowerCase()}`;
    ctx.res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file)}`,
      'Cache-Control': 'private, max-age=300',
    });
    ctx.res.end(Buffer.from(buf));
  });

  // GET /images/:id/preview: a small, fast image for a sheet to show
  // instead of the full original — the original scaled to at most 1024px
  // (cached once), or, when there is no original (a synthetic board's own
  // shape, or a purged upload), this image's S=128 ladder cell. `missing`
  // always 404s regardless of what's on disk — CONTEXT.md's "Missing" is a
  // placeholder state the sheet draws itself, not a fetch.
  // POST /images/:id/extract {fx, fy, fw, fh, label?} (CONTEXT.md
  // "Extract"): a region of this picture becomes a picture of its own on
  // the same board (extract.ts). Seeing the picture is not enough: it adds
  // an image, so it needs upload access and counts against the upload
  // limit.
  router.post('/images/:id/extract', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    await boardForUploading(userId, image.board_id);
    if (image.missing) return json(ctx.res, 404, { error: 'missing' });
    const body = (await readJsonBody(ctx.req)) as Record<string, unknown>;
    const fraction = parseFraction(body);
    if (!fraction) {
      return json(ctx.res, 400, {
        error: 'fx, fy in 0..1 and fw, fh above 0 are required',
      });
    }
    const limit = checkLimit('upload', userId, 1);
    if (!limit.allowed) {
      return tooManyRequests(ctx.res, 'upload', limit.retryAfter);
    }
    const label =
      typeof body.label === 'string' ? body.label.slice(0, 120) : '';
    const extracted = await extractRegion(image, fraction, label, userId);
    if (!extracted) return json(ctx.res, 404, { error: 'no original to crop' });
    if ('reason' in extracted)
      return json(ctx.res, extracted.status, { error: extracted.reason });
    json(ctx.res, 202, extracted);
  });

  router.get('/images/:id/preview', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    if (image.missing) return json(ctx.res, 404, { error: 'missing' });
    const buf = await previewOf(image);
    if (!buf) return json(ctx.res, 404, { error: 'no preview available' });

    sendPicture(ctx, buf, pictureType(buf));
  });

  router.patch('/images/:id', async (ctx) => {
    const userId = requireAuth(ctx);
    const image = await imageForViewing(userId, param(ctx, 'id'));
    const body = (await readJsonBody(ctx.req)) as UpdateImagePropertiesRequest;
    if (!isProperties(body.properties)) {
      return json(ctx.res, 400, {
        error: 'properties must be a valid property map',
      });
    }
    // Saved unchanged, nothing on the map moves, and saying it did would
    // throw away every order and coarse tile of the board.
    await changeBoard(image.board_id, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE images SET properties = $1
         WHERE id = $2 AND properties IS DISTINCT FROM $1::jsonb`,
        [JSON.stringify(body.properties), image.id],
      );
      return (rowCount ?? 0) > 0;
    });
    const response: UpdateImagePropertiesResponse = {
      properties: body.properties,
    };
    json(ctx.res, 200, response);
  });

  // DELETE /images/:id (docs/phases/3-groups.md section 4): the image goes
  // missing and keeps its slot and its claims (removal.ts#removeImage).
  router.del('/images/:id', async (ctx) => {
    const userId = requireAuth(ctx);
    const imageId = param(ctx, 'id');
    await removeImage(await imageForDeleting(userId, imageId));
    json(ctx.res, 200, {});
  });

  router.get('/boards/:id/tiles/:sortId/:z/:x/:yfile', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);

    const sort = parseSortId(param(ctx, 'sortId'));
    if (!sort) return json(ctx.res, 400, { error: 'bad sort id' });

    const z = Number(param(ctx, 'z')) as Zoom;
    if (!ZOOMS.includes(z)) return json(ctx.res, 400, { error: 'bad zoom' });

    const m = /^(-?\d+)\.png$/.exec(param(ctx, 'yfile'));
    if (!m) return json(ctx.res, 400, { error: 'bad tile' });
    const x = Number(param(ctx, 'x'));
    const y = Number(m[1]);

    const result = await tileFor(
      boardId,
      sort,
      z,
      x,
      y,
      cellPx(z),
      `${ctx.url.pathname}?grid=${GRID_LAYOUT_VERSION}`,
    );
    recordTileCache(result.cache);

    // Roadmap item 7: `?v=` names the order build the client is showing.
    // When the served pixels are that build's and final, the browser keeps
    // them for good: the next build is a new token and so a new URL. Any
    // other `v` is a tile from a different build than the client asked
    // for, and must not be kept under that URL.
    const token = orderToken(result.version);
    const asked = ctx.url.searchParams.get('v');
    const cacheControl =
      asked === null
        ? 'private, max-age=60'
        : asked === token && result.final
          ? 'private, max-age=31536000, immutable'
          : 'no-store';
    ctx.res.writeHead(200, {
      // Coarse tiles drawn before 2026-12-24 are PNG files.
      'Content-Type': pictureType(result.png),
      'X-Cache': result.cache,
      'X-Order-Version': token,
      'Server-Timing': `rank;dur=${result.rankMs.toFixed(2)}, compose;dur=${result.composeMs.toFixed(2)}`,
      'Cache-Control': cacheControl,
    });
    ctx.res.end(result.png);
  });

  router.get('/boards/:id/sections', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const sort = parseSortOrDefault(ctx.url.searchParams.get('sort'));
    const build = await buildOf(boardId, sort);
    sayOrder(ctx.res, build);
    const response: GetSectionsResponse = await sectionsFor(build);
    json(ctx.res, 200, response);
  });

  // Forces a rank rebuild and an immediate materialise for one sort —
  // docs/phases/1-map.md's definition of done ("after POST .../rebuild and
  // the materialise job, a z=-3 tile returns X-Cache: disk"). Everything
  // else reaches a rebuild lazily (ensureRank) or via the debounced
  // rank-rebuild job; this route is for the measurement/manual path.
  router.post('/boards/:id/sort/:sortId/rebuild', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const sort = parseSortId(param(ctx, 'sortId'));
    if (!sort) return json(ctx.res, 400, { error: 'bad sort id' });
    await forceRebuildRank(boardId, sort);
    await schedule('materialise', { boardId, sortId: param(ctx, 'sortId') });
    const response: RebuildSortResponse = { ok: true };
    json(ctx.res, 202, response);
  });

  // Phase 5 section 4 (docs/phases/5-hardening.md "Operability"): every
  // enqueue* function in worker/jobs.ts puts `boardId` in the job's
  // payload (ladder, rank-rebuild, materialise all do), so filtering by
  // `payload->>'boardId'` covers every kind with one query — under
  // boardForManagingAllowlist, same gate as the allowlist and the delete
  // confirmation (this is operational visibility into the board, not a
  // viewer's concern).
  router.get('/boards/:id/jobs', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForManagingAllowlist(userId, boardId);
    const state = ctx.url.searchParams.get('state') ?? 'failed';
    const { rows } = await pool.query(
      `SELECT id, kind, state, attempts, last_error, run_after, created_at
       FROM jobs WHERE payload->>'boardId' = $1 AND state = $2
       ORDER BY created_at DESC LIMIT 200`,
      [boardId, state],
    );
    const response: ListJobsResponse = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      state: r.state,
      attempts: r.attempts,
      error: r.last_error,
      runAfter: r.run_after.toISOString(),
      createdAt: r.created_at.toISOString(),
    }));
    json(ctx.res, 200, response);
  });

  // POST /jobs/:id/retry — worker/index.ts's backoff/dead-letter puts a
  // job here after MAX_ATTEMPTS_BACKOFF failures; this resets it to
  // pending, attempts 0, due immediately, same as a brand-new job. The
  // job id alone doesn't say who may retry it, so the board id is read out
  // of its own payload first (every kind carries one) and THAT is what
  // boardForManagingAllowlist gates on — the same "existence must not
  // leak" shape as sheetForDeleting (access/index.ts): a job that doesn't
  // exist and a job on a board this user can't manage both refuse, the
  // first with 404 (nothing to leak — no board id to check access
  // against) and the second with 403.
  router.post('/jobs/:id/retry', async (ctx) => {
    const userId = requireAuth(ctx);
    const jobId = Number(param(ctx, 'id'));
    if (!Number.isInteger(jobId)) {
      return json(ctx.res, 400, { error: 'bad job id' });
    }
    const { rows } = await pool.query(
      'SELECT id, payload, state FROM jobs WHERE id = $1',
      [jobId],
    );
    const job = rows[0];
    if (!job) return json(ctx.res, 404, { reason: 'job not found' });
    const boardId = (job.payload as { boardId?: string }).boardId;
    if (!boardId) return json(ctx.res, 404, { reason: 'job not found' });
    await boardForManagingAllowlist(userId, boardId);
    if (job.state !== 'failed') {
      return json(ctx.res, 400, { error: 'job is not failed' });
    }
    await retryFailed(jobId);
    const response: RetryJobResponse = { ok: true };
    json(ctx.res, 200, response);
  });

  // GET/PUT /boards/:id/selection (docs/phases/6-product.md "Selection"):
  // a set of image ids owned by the viewer, per board — never ranks (a
  // rank changes with the sort; ../../.claude/rules/ladder-slot-vs-rank.md
  // "a pin or a selection on the map is a client overlay"). boardForViewing
  // is the one access function; the selection is the viewer's OWN, so
  // nothing stronger is needed to read or write it.
  router.get('/boards/:id/selection', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const { rows } = await pool.query(
      'SELECT image_ids FROM board_selections WHERE user_id = $1 AND board_id = $2',
      [userId, boardId],
    );
    const response: GetBoardSelectionResponse = {
      imageIds: rows[0]?.image_ids ?? [],
    };
    json(ctx.res, 200, response);
  });

  router.put('/boards/:id/selection', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const body = (await readJsonBody(ctx.req)) as PutBoardSelectionRequest;
    if (
      !Array.isArray(body.imageIds) ||
      !body.imageIds.every((id) => typeof id === 'string' && UUID_RE.test(id))
    ) {
      return json(ctx.res, 400, {
        error: 'imageIds must be an array of valid image ids',
      });
    }
    const requested = body.imageIds;

    // Dedupe, preserving first-seen (tray) order, then cap.
    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const id of requested) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      deduped.push(id);
    }
    const capped = deduped.slice(0, SELECTION_CAP);

    // Every id must belong to this board — a stale id from a sort change
    // or a different board is dropped rather than stored, order preserved.
    let imageIds = capped;
    if (capped.length > 0) {
      const { rows } = await pool.query(
        'SELECT id FROM images WHERE board_id = $1 AND id = ANY($2::uuid[])',
        [boardId, capped],
      );
      const onBoard = new Set(rows.map((r) => r.id as string));
      imageIds = capped.filter((id) => onBoard.has(id));
    }

    await pool.query(
      `INSERT INTO board_selections (user_id, board_id, image_ids, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (user_id, board_id)
       DO UPDATE SET image_ids = $3, updated_at = now()`,
      [userId, boardId, imageIds],
    );
    const response: PutBoardSelectionResponse = { imageIds };
    json(ctx.res, 200, response);
  });

  // POST /boards/:id/selection/range {sort, fromRank, toRank} — resolves a
  // rank range to ids server-side (design.md §5.1) so a band/range select
  // over a million-cell board never pages ranks to the client.
  router.post('/boards/:id/selection/range', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const body = (await readJsonBody(ctx.req)) as SelectionRangeRequest;
    const sort = parseSortId(body.sort);
    if (!sort) return json(ctx.res, 400, { error: 'bad sort id' });
    if (
      !Number.isSafeInteger(body.fromRank) ||
      !Number.isSafeInteger(body.toRank) ||
      body.fromRank > 2_147_483_647 ||
      body.toRank > 2_147_483_647 ||
      body.fromRank < 0 ||
      body.toRank < 0
    ) {
      return json(ctx.res, 400, {
        error: 'fromRank/toRank must be integers >= 0',
      });
    }
    if (body.mode !== undefined && body.mode !== 'band') {
      return json(ctx.res, 400, { error: 'bad selection mode' });
    }
    // C3: the ranks were read off a map showing build `v`. If the order
    // has moved on, the same ranks are other images: refuse, and name the
    // build the client should refetch.
    const build = await buildOf(boardId, sort);
    sayOrder(ctx.res, build);
    if (body.v !== undefined && body.v !== build.token) {
      return json(ctx.res, 409, { error: 'the order has changed' });
    }
    const imageIds =
      body.mode === 'band'
        ? await imageIdsInRankBand(
            build,
            body.fromRank,
            body.toRank,
            SHEET_LIMIT,
          )
        : await imageIdsInRankRange(
            build,
            body.fromRank,
            body.toRank,
            SELECTION_CAP,
          );
    const response: SelectionRangeResponse = { imageIds };
    json(ctx.res, 200, response);
  });

  // GET /boards/:id/find?sort=&q=&filter= (docs/phases/6-product.md "Find
  // and filter"): matches under the given sort as ranks, capped at 10,000,
  // ascending — reads the sort's current order like every other rank reader
  // (find.ts, ranks.ts#rankOrder).
  router.get('/boards/:id/find', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const sort = parseSortOrDefault(ctx.url.searchParams.get('sort'));
    const q = ctx.url.searchParams.get('q');
    if (q !== null && q.length > 200) {
      return json(ctx.res, 400, { error: 'q must be at most 200 characters' });
    }

    let filter: FilterClause[] = [];
    const filterParam = ctx.url.searchParams.get('filter');
    if (filterParam) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(filterParam);
      } catch {
        return json(ctx.res, 400, { error: 'filter must be JSON' });
      }
      if (!Array.isArray(parsed)) {
        return json(ctx.res, 400, { error: 'filter must be an array' });
      }
      if (parsed.length > 32) {
        return json(ctx.res, 400, {
          error: 'filter supports at most 32 clauses',
        });
      }
      filter = parsed as FilterClause[];
    }

    // `window=<fromRank>-<toRank>`: every match in those ranks, uncapped,
    // for dimming exactly what the map shows.
    let window: { from: number; to: number } | undefined;
    const windowParam = ctx.url.searchParams.get('window');
    if (windowParam !== null) {
      const m = /^(\d+)-(\d+)$/.exec(windowParam);
      const from = Number(m?.[1]);
      const to = Number(m?.[2]);
      if (!m || to < from || to - from + 1 > FIND_WINDOW_MAX) {
        return json(ctx.res, 400, {
          error: `window must be <fromRank>-<toRank>, at most ${FIND_WINDOW_MAX} ranks wide`,
        });
      }
      window = { from, to };
    }

    try {
      const label = ctx.url.searchParams.get('label');
      const relation = ctx.url.searchParams.get('relation');
      if ((label?.length ?? 0) > 200 || (relation?.length ?? 0) > 200) {
        return json(ctx.res, 400, {
          error: 'label and relation must be at most 200 characters',
        });
      }
      const build = await buildOf(boardId, sort);
      const { ranks, imageIds, count } = await findRanks(
        build,
        q,
        filter,
        {
          ...(label ? { label } : {}),
          ...(relation ? { relation } : {}),
          annotated: ctx.url.searchParams.get('annotated') === '1',
        },
        window,
      );
      sayOrder(ctx.res, build);
      const response: FindBoardResponse = { ranks, imageIds, count };
      json(ctx.res, 200, response);
    } catch (err) {
      // The grammar's refusals (a bad op for the property's type, a wrong
      // value shape) are the asker's: 400. The database's are not.
      if (err instanceof FilterRefused) {
        return json(ctx.res, 400, { error: err.message });
      }
      throw err;
    }
  });

  // GET /boards/:id/similar?image=&sort=&limit= and GET /boards/:id/search?
  // text=&sort=&limit= (CONTEXT.md "Embedding", roadmap stage 4): images by
  // meaning, best first, as ranks under the viewer's sort — the shape find
  // returns, so the map dims the rest the same way. 503 while embeddings are
  // off (env.EMBEDDINGS).
  const MEANING_LIMIT = 1_000;
  function meaningLimit(ctx: { url: URL }): number {
    const asked = Number(ctx.url.searchParams.get('limit') ?? SHEET_LIMIT);
    return Number.isInteger(asked) && asked > 0
      ? Math.min(asked, MEANING_LIMIT)
      : SHEET_LIMIT;
  }

  // GET /boards/:id/duplicates?image=&sort= (CONTEXT.md "Near-duplicate")
  // has the same shape: the images that are nearly this one, which a
  // person may then accept or decline. `meaning/duplicates.ts` says why
  // it takes pixels as well as meaning.
  // What every meaning route checks, in one order: signed in and allowed
  // to see the board, embeddings on (503), and for a route about one
  // picture, that picture on THIS board (400): an image of a board the
  // viewer cannot see must never become a query here. Null means the
  // request has already been answered.
  async function askMeaning(
    ctx: Parameters<Parameters<typeof router.get>[1]>[0],
    anchored: boolean,
  ): Promise<{ boardId: string; image: string } | null> {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    if (!env.EMBEDDINGS) {
      json(ctx.res, 503, { error: 'embeddings are off' });
      return null;
    }
    const image = ctx.url.searchParams.get('image') ?? '';
    if (anchored) {
      // Compared as a uuid: as text it could not use the primary key, and
      // read every image of the board (130 ms on a million).
      const { rows } = UUID_RE.test(image)
        ? await pool.query<{ id: string }>(
            'SELECT id FROM images WHERE board_id = $1 AND id = $2',
            [boardId, image],
          )
        : { rows: [] };
      if (!rows[0]) {
        json(ctx.res, 400, { error: 'image is not on this board' });
        return null;
      }
      return { boardId, image: rows[0].id };
    }
    return { boardId, image };
  }

  for (const [path, find] of [
    [
      '/boards/:id/similar',
      (build: Build, image: string, ctx: { url: URL }) =>
        similarTo(build, image, meaningLimit(ctx)),
    ],
    [
      '/boards/:id/duplicates',
      (build: Build, image: string) => duplicatesOf(build, image),
    ],
  ] as const) {
    router.get(path, async (ctx) => {
      const asked = await askMeaning(ctx, true);
      if (!asked) return;
      const { boardId, image } = asked;
      const sort = parseSortOrDefault(ctx.url.searchParams.get('sort'));
      const build = await buildOf(boardId, sort);
      sayOrder(ctx.res, build);
      const matches = await find(build, image, ctx);
      if (matches === null) {
        return json(ctx.res, 409, { error: 'image is not embedded yet' });
      }
      const response: MeaningResponse = { matches };
      return json(ctx.res, 200, response);
    });
  }

  // GET /boards/:id/duplicate-groups (meaning/sweep.ts): every group of
  // near-duplicates on the board, from the last sweep, largest first.
  // `complete` is false until the board has been swept once.
  router.get('/boards/:id/duplicate-groups', async (ctx) => {
    const asked = await askMeaning(ctx, false);
    if (!asked) return;
    const response: DuplicateGroupsResponse = await duplicateGroups(
      asked.boardId,
    );
    return json(ctx.res, 200, response);
  });

  // GET /boards/:id/label-suggestions?image=&limit=[&fx=&fy=&fw=&fh=]
  // (meaning/labels.ts): the board's own label terms that best describe the
  // image, or with fx..fh the region of it being drawn, best first, as
  // {suggestions: [{term, score}]}. Statuses as /similar; a region needs
  // no stored embedding, and a missing original is 404.
  router.get('/boards/:id/label-suggestions', async (ctx) => {
    const meaning = await askMeaning(ctx, true);
    if (!meaning) return;
    const { boardId, image } = meaning;
    const asked = Number(ctx.url.searchParams.get('limit') ?? 5);
    const limit =
      Number.isInteger(asked) && asked > 0 ? Math.min(asked, 50) : 5;
    // fx, fy, fw, fh: the region being drawn, scored on its own.
    const params = ctx.url.searchParams;
    if (params.has('fx')) {
      const region = parseFraction({
        fx: Number(params.get('fx')),
        fy: Number(params.get('fy')),
        fw: Number(params.get('fw')),
        fh: Number(params.get('fh')),
      });
      if (!region) {
        return json(ctx.res, 400, {
          error: 'fx, fy in 0..1 and fw, fh above 0 are required',
        });
      }
      const { rows } = await pool.query(
        'SELECT board_id, sha256 FROM images WHERE id = $1',
        [image],
      );
      const found = await suggestRegionLabels(boardId, rows[0], region, limit);
      if (found === null) {
        return json(ctx.res, 404, { error: 'the original is missing' });
      }
      const response: LabelSuggestionsResponse = { suggestions: found };
      return json(ctx.res, 200, response);
    }
    const suggestions = await suggestLabels(boardId, image, limit);
    if (suggestions === null) {
      return json(ctx.res, 409, { error: 'image is not embedded yet' });
    }
    const response: LabelSuggestionsResponse = { suggestions };
    return json(ctx.res, 200, response);
  });

  router.get('/boards/:id/search', async (ctx) => {
    const asked = await askMeaning(ctx, false);
    if (!asked) return;
    const { boardId } = asked;
    const text = (ctx.url.searchParams.get('text') ?? '').trim();
    if (!text || text.length > 200) {
      return json(ctx.res, 400, { error: 'text must be 1 to 200 characters' });
    }
    const sort = parseSortOrDefault(ctx.url.searchParams.get('sort'));
    const build = await buildOf(boardId, sort);
    sayOrder(ctx.res, build);
    const response: MeaningResponse = {
      matches: await searchText(build, text, meaningLimit(ctx)),
    };
    return json(ctx.res, 200, response);
  });

  // POST /boards/:id/imports {path} and GET /boards/:id/imports/:importId
  // (CONTEXT.md "Folder import"): fill a board from a folder on the
  // server's disk, under a root the operator allowed. Anyone who may upload
  // to the board may import; the roots are what bound it.
  router.post('/boards/:id/imports', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForUploading(userId, boardId);
    const body = (await readJsonBody(ctx.req)) as
      | Partial<StartFolderImportRequest>
      | undefined;
    if (typeof body?.path !== 'string' || !body.path.trim()) {
      return json(ctx.res, 400, { error: 'path is required' });
    }
    try {
      const started: FolderImport = await startFolderImport(
        boardId,
        userId,
        body.path,
      );
      return json(ctx.res, 202, started);
    } catch (err) {
      if (err instanceof ImportRefused) {
        return json(ctx.res, err.status, { error: err.message });
      }
      throw err;
    }
  });

  router.get('/boards/:id/imports/:importId', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForViewing(userId, boardId);
    const found: FolderImport | null = await folderImport(
      boardId,
      param(ctx, 'importId'),
    );
    if (!found) return json(ctx.res, 404, { error: 'no such import' });
    return json(ctx.res, 200, found);
  });

  // POST /boards/:id/imports/:importId/resume: a stopped import (the
  // group's storage was full) starts again on the file it stopped at.
  // 409 unless it is stopped.
  router.post('/boards/:id/imports/:importId/resume', async (ctx) => {
    const userId = requireAuth(ctx);
    const boardId = param(ctx, 'id');
    await boardForUploading(userId, boardId);
    const importId = param(ctx, 'importId');
    if (!(await resumeFolderImport(boardId, importId))) {
      return json(ctx.res, 409, { error: 'this import is not stopped' });
    }
    const found = await folderImport(boardId, importId);
    return json(ctx.res, 200, found);
  });
}
