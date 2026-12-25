// The two heavy pages, loaded when they are first needed. The board brings
// the map library, which is two thirds of the app's script, and someone
// signing in, reading a group's page or following a report link waited
// for all of it.
//
// Their CSS still arrives at the start (page-styles.ts).
import { lazy } from 'react';

const loadBoard = () => import('./Board.tsx');
const loadSheet = () => import('../sheet/Sheet.tsx');

export const Board = lazy(() =>
  loadBoard().then((m) => ({ default: m.Board })),
);
export const Sheet = lazy(() =>
  loadSheet().then((m) => ({ default: m.Sheet })),
);

/** Asks now for the page an address opens, beside the session check
 * instead of after it. */
export function preloadPage(pathname: string): void {
  const load = pathname.startsWith('/b/')
    ? loadBoard
    : pathname.startsWith('/s/')
      ? loadSheet
      : null;
  // A failure is met again, and shown, where the page is rendered.
  load?.().catch(() => {});
}

/** Fetches both once the browser has nothing better to do, so the first
 * board opened from a group's page does not wait for its script. */
export function preloadPagesWhenIdle(): () => void {
  const load = () => {
    preloadPage('/b/');
    preloadPage('/s/');
  };
  if (!('requestIdleCallback' in window)) {
    const timer = setTimeout(load, 2_000);
    return () => clearTimeout(timer);
  }
  const id = window.requestIdleCallback(load, { timeout: 5_000 });
  return () => window.cancelIdleCallback(id);
}
