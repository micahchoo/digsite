// Counts the statements some work sends to Postgres, so a test can hold a
// path to a number of round trips. Every query goes through pg's Client,
// the pool's included.
import pg from 'pg';

export async function statementsDuring<T>(
  work: () => Promise<T>,
): Promise<{ result: T; statements: string[] }> {
  const statements: string[] = [];
  const original = pg.Client.prototype.query;
  // biome-ignore lint/suspicious/noExplicitAny: pg's overloads do not matter here.
  pg.Client.prototype.query = function (this: unknown, ...args: any[]) {
    const [first] = args;
    statements.push(typeof first === 'string' ? first : (first?.text ?? ''));
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    return (original as any).apply(this, args);
  } as typeof original;
  try {
    return { result: await work(), statements };
  } finally {
    pg.Client.prototype.query = original;
  }
}
