---
paths:
  - "web/src/sheet/room*.ts"
  - "web/src/sheet/sync.ts"
  - "server/src/sheets/room.ts"
---

# sheet: an edit reaches the server, or the page says it has not

Two defects lost edits with nothing said, both reproduced 2026-12-24.

- **The page joined its room once.** A new connection has joined nothing,
  and the server ignores a socket outside a room, so after one lost
  connection no edit was saved until a reload.
- **The save kept the last sender's scene only.** A client sends its whole
  scene; two people drawing in the same moment each send one without the
  other's work, and the later replaced the earlier before the save.

## What must stay true

- **Join on every `connect`** (`room-link.ts`), and send nothing from
  outside the room. socket.io lets go of what it buffered BEFORE `connect`
  handlers run, so a buffered scene arrives before the join and is dropped.
- **Every `joined` compares and sends what the room lacks**
  (`sync.ts#catchUp`), by the merge's own rule (`merge.ts#wins`). Do not
  trust "already sent": a dying connection takes scenes with it.
- **A refusal that is not an answer is tried again**: `join-denied` with
  `error`, and both `limited` reasons. The server hangs up after a refused
  join, and socket.io does not reconnect after that by itself.
- **Scenes waiting to be saved are merged, never replaced**
  (`room.ts#scheduleSnapshot`), and `joined` carries them.
- **A scene is let go of only when its save has committed**
  (`room.ts#save`). A save that failed is tried again, except where the
  scene itself was refused: kept, it would fail everyone's next save.
- **The page says it is out of the room** (`sheet-offline`).

Verify with `cd web && bun test room-link sheet-sync`, `cd server && bun
test sheet-rooms-across`, and `bun run e2e:fresh src/sheet-reconnect.ts`.
