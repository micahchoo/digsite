// The socket (docs/phases/2-sheet.md section 3): the scene in and out,
// presence pointers and the peer roster. Staying joined is
// room-link.ts#createRoomLink, what the scene does in each direction is
// sync.ts#createSceneSync; this hook holds the socket and the
// React state the page shows. Talks to the canvas only through
// `CanvasHandle`.
import type {
  JoinedPayload,
  PeersPayload,
  PointerBroadcastPayload,
} from '@digsite/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { SERVER_ORIGIN } from '../lib/api.ts';
import type { CanvasHandle, SceneElement } from './canvas/types.ts';
import { canSendPointer } from './presence.ts';
import { type RoomLink, createRoomLink } from './room-link.ts';
import { type SceneSync, createSceneSync } from './sync.ts';

/** Long enough that a blink of the network says nothing. */
const OFFLINE_AFTER_MS = 3_000;

const after = (ms: number, fn: () => void) => {
  const handle = window.setTimeout(fn, ms);
  return () => window.clearTimeout(handle);
};

export interface Peer {
  id: string;
  name: string;
}

export interface RoomStatus {
  emits: number;
  recvs: number;
  lastEmitAt: number | null;
  lastRecvAt: number | null;
  peers: Peer[];
}

export interface RoomDeps {
  sheetId: string;
  getHandle: () => CanvasHandle | null;
  /** Every image id the socket's 'joined' payload references, beyond what
   * the caller's own `GET /sheets/:id` already knew (an image another peer
   * added between that fetch and this join) — loaded the same way. */
  loadImages: (imageIds: string[]) => void | Promise<void>;
  /** Fired after 'joined' or a remote 'scene' delta lands on the canvas —
   * the caller re-reads `getHandle()!.elements()` for its own state (the
   * overlay, the dangling list) rather than room.ts keeping a second copy. */
  onRemoteChange: () => void;
}

export interface Room {
  denied: string | null;
  /** Edits have not been reaching the server for OFFLINE_AFTER_MS. */
  offline: boolean;
  peers: Peer[];
  peerPointers: PointerBroadcastPayload[];
  getStatus: () => RoomStatus;
  /** A change made on this sheet (sync.ts#publish): corrected, written
   * back, then sent when something syncable changed. Returns what the
   * caller's own state should hold. */
  publish: (elements: SceneElement[]) => SceneElement[];
  /** Throttled client-side to `presence.ts#POINTER_RATE_PER_S`, on top of
   * the server's own per-socket rate limit. */
  sendPointer: (x: number, y: number, selectedIds: string[]) => void;
}

export function useRoom(deps: RoomDeps): Room {
  const { sheetId, getHandle, loadImages, onRemoteChange } = deps;

  const linkRef = useRef<RoomLink | null>(null);
  const syncRef = useRef<SceneSync | null>(null);
  const lastPointerSentRef = useRef<number | null>(null);
  const statusRef = useRef<RoomStatus>({
    emits: 0,
    recvs: 0,
    lastEmitAt: null,
    lastRecvAt: null,
    peers: [],
  });
  const [, bumpTick] = useState(0);
  const rerender = useCallback(() => bumpTick((n) => n + 1), []);

  const [denied, setDenied] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [peerPointers, setPeerPointers] = useState<PointerBroadcastPayload[]>(
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `getHandle`/`loadImages`/`onRemoteChange`/`rerender` are stable identities (Sheet.tsx's own useCallback with []/[tools] deps, and `rerender` above with []) — re-running this effect on their identity would tear down and rejoin the room for no reason; `sheetId` is the only dependency that should ever reopen the socket.
  useEffect(() => {
    if (!sheetId) return;
    let cancelled = false;
    const socket = io(SERVER_ORIGIN, { withCredentials: true });
    setDenied(null);
    setOffline(false);
    let cancelOffline: (() => void) | null = null;
    const present = (inRoom: boolean) => {
      if (inRoom) {
        cancelOffline?.();
        cancelOffline = null;
        setOffline(false);
      } else {
        cancelOffline ??= after(OFFLINE_AFTER_MS, () => setOffline(true));
      }
    };
    present(false);
    let pendingJoinedPeers: string[] | null = null;
    let receivedPeerRoster = false;
    const sync = createSceneSync({
      scene: getHandle,
      send: (elements) => {
        if (!linkRef.current?.send('scene', { elements })) return;
        statusRef.current = {
          ...statusRef.current,
          lastEmitAt: Date.now(),
          emits: statusRef.current.emits + 1,
        };
        rerender();
      },
      loadImages,
      landed: (scenes) => {
        if (cancelled) return;
        // joined carries ids only; the named peers event can arrive while
        // pictures load, so its roster wins over these blank names.
        if (pendingJoinedPeers !== null) {
          if (!receivedPeerRoster) {
            const joinedAsPeers = pendingJoinedPeers.map((id) => ({
              id,
              name: '',
            }));
            setPeers(joinedAsPeers);
            statusRef.current = { ...statusRef.current, peers: joinedAsPeers };
          }
          pendingJoinedPeers = null;
        }
        if (scenes > 0) {
          statusRef.current = {
            ...statusRef.current,
            lastRecvAt: Date.now(),
            recvs: statusRef.current.recvs + scenes,
          };
        }
        onRemoteChange();
        rerender();
      },
    });
    syncRef.current = sync;

    linkRef.current = createRoomLink<JoinedPayload>(socket, sheetId, {
      joined: ({ elements, peers: joinedPeers }) => {
        pendingJoinedPeers = joinedPeers;
        receivedPeerRoster = false;
        sync.catchUp(elements);
        void sync.receive(elements);
      },
      denied: (reason) => {
        cancelOffline?.();
        setDenied(reason);
      },
      present,
      dropped: () => sync.sendAll(),
      after,
    });

    // `peers` carries {id,name} objects (PeersPayload, phase 2 section 3)
    // — the stub sends them too; `users` (ids only) is read as a fallback
    // so this still degrades against a peers payload with no names. Also
    // prunes peerPointers for anyone who just left, so a departed peer's
    // cursor never lingers.
    socket.on('peers', (payload: PeersPayload) => {
      if (cancelled) return;
      const list = payload.peers?.length
        ? payload.peers
        : payload.users.map((u) => ({ id: u, name: u }));
      const asPeers = list.map((p) => ({ id: p.id, name: p.name || p.id }));
      receivedPeerRoster = true;
      setPeers(asPeers);
      statusRef.current = { ...statusRef.current, peers: asPeers };
      const live = new Set(list.map((p) => p.id));
      setPeerPointers((prev) => prev.filter((p) => live.has(p.user)));
      rerender();
    });

    // A peer's pointer (docs/phases/2-sheet.md section 3): never persisted,
    // replaced by user id on every event.
    socket.on('pointer', (payload: PointerBroadcastPayload) => {
      if (cancelled) return;
      setPeerPointers((prev) => [
        ...prev.filter((p) => p.user !== payload.user),
        payload,
      ]);
    });

    socket.on('scene', ({ elements: remote }: { elements: unknown[] }) => {
      if (cancelled) return;
      void sync.receive(remote, { delta: true });
    });

    return () => {
      cancelled = true;
      sync.stop();
      syncRef.current = null;
      cancelOffline?.();
      linkRef.current?.stop();
      linkRef.current = null;
    };
  }, [sheetId]);

  const publish = useCallback(
    (elements: SceneElement[]) =>
      syncRef.current ? syncRef.current.publish(elements) : elements,
    [],
  );

  const sendPointer = useCallback(
    (x: number, y: number, selectedIds: string[]) => {
      const now = Date.now();
      if (!canSendPointer(now, lastPointerSentRef.current)) return;
      if (linkRef.current?.send('pointer', { x, y, selectedIds }))
        lastPointerSentRef.current = now;
    },
    [],
  );

  return {
    denied,
    offline,
    peers,
    peerPointers,
    getStatus: () => ({ ...statusRef.current }),
    publish,
    sendPointer,
  };
}
