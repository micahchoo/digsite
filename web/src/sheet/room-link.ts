// Staying in a sheet's room (CONTEXT.md "Snapshot"). The server hears a
// socket only after it has joined, and a new connection has joined
// nothing: the page has to join on every one. Until 2026-12-24 it joined
// once, so after one lost connection every edit was dropped by the server,
// with nothing said.
//
// It also may not send early. socket.io holds what is emitted while
// disconnected and lets it go BEFORE the 'connect' handler runs, so before
// the join, and the server ignores it. So nothing is sent from outside the
// room; what was missed is sent on the way in (sync.ts#catchUp).
import type { JoinDeniedPayload, LimitedPayload } from '@digsite/shared';

/** What this needs of a socket.io client socket. */
export interface LinkSocket {
  // biome-ignore lint/suspicious/noExplicitAny: socket.io's own handler type.
  on(event: string, handler: (payload: any) => void): unknown;
  emit(event: string, payload: unknown): unknown;
  connect(): unknown;
  disconnect(): unknown;
}

export interface RoomLinkEvents<Joined> {
  joined: (payload: Joined) => void;
  /** Refused for good: no right to the sheet, or no such sheet. */
  denied: (reason: string) => void;
  /** Whether edits reach the server now. */
  present: (inRoom: boolean) => void;
  /** The server's rate limit dropped a scene: send it again. */
  dropped: () => void;
  /** Runs `fn` after `ms`; returns a cancel. */
  after: (ms: number, fn: () => void) => () => void;
}

const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** The rate limit's window (server limits.ts 'scene-emit') is a second. */
const RESEND_MS = 1_000;

export function createRoomLink<Joined>(
  socket: LinkSocket,
  sheetId: string,
  events: RoomLinkEvents<Joined>,
) {
  let inRoom = false;
  let stopped = false;
  let tries = 0;
  let cancelRetry: (() => void) | null = null;
  let cancelResend: (() => void) | null = null;

  function stop() {
    stopped = true;
    inRoom = false;
    cancelRetry?.();
    cancelResend?.();
    socket.disconnect();
  }

  socket.on('connect', () => {
    if (!stopped) socket.emit('join', { sheetId });
  });

  socket.on('joined', (payload: Joined) => {
    if (stopped) return;
    inRoom = true;
    tries = 0;
    events.present(true);
    events.joined(payload);
  });

  socket.on('disconnect', (reason: string) => {
    if (stopped) return;
    inRoom = false;
    events.present(false);
    // socket.io connects again by itself, except when the server hung up,
    // which it does after a refused join.
    if (reason !== 'io server disconnect') return;
    const wait = Math.min(RETRY_MS * 2 ** tries, RETRY_MAX_MS);
    tries++;
    cancelRetry?.();
    cancelRetry = events.after(wait, () => socket.connect());
  });

  socket.on('join-denied', ({ reason }: JoinDeniedPayload) => {
    // 'error' is the server's trouble (a database starting up), not an
    // answer: it hangs up, and 'disconnect' tries again.
    if (stopped || reason === 'error') return;
    stop();
    events.denied(reason);
  });

  socket.on('limited', ({ reason }: LimitedPayload) => {
    // 'socket-connect' is followed by a hang-up, tried again above.
    if (stopped || reason !== 'scene-emit' || cancelResend) return;
    cancelResend = events.after(RESEND_MS, () => {
      cancelResend = null;
      events.dropped();
    });
  });

  return {
    /** Sends from inside the room, else does nothing; whether it was sent. */
    send(event: string, payload: unknown): boolean {
      if (!inRoom) return false;
      socket.emit(event, payload);
      return true;
    },
    stop,
  };
}

export type RoomLink = ReturnType<typeof createRoomLink>;
