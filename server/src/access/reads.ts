// The only reads of the plugin's membership tables that are not access
// decisions: lists shown on a page, and the member id a plugin route wants.
// They live beside the intents so the seam holds — see
// ../../../.claude/rules/access-one-function-per-intent.md — and every
// caller has already passed the one access function for its intent.

import type { Pool } from 'pg';
import { pool } from '../db/pool.ts';

export type GroupOfUser = { id: string; name: string; role: string };
export type MemberListed = {
  userId: string;
  email: string;
  name: string;
  role: string;
};

export async function groupsOfUser(
  userId: string,
  db: Pool = pool,
): Promise<GroupOfUser[]> {
  const { rows } = await db.query(
    `SELECT o.id, o.name, m.role FROM "organization" o
     JOIN "member" m ON m."organizationId" = o.id
     WHERE m."userId" = $1 ORDER BY o.name`,
    [userId],
  );
  return rows;
}

export async function membersOfGroup(
  orgId: string,
  db: Pool = pool,
): Promise<MemberListed[]> {
  const { rows } = await db.query(
    `SELECT m."userId", u.email, u.name, m.role FROM "member" m
     JOIN "user" u ON u.id = m."userId"
     WHERE m."organizationId" = $1 ORDER BY u.name`,
    [orgId],
  );
  return rows;
}

/** A group's name; '' when it is gone. */
export async function groupNameOf(
  orgId: string,
  db: Pool = pool,
): Promise<string> {
  const { rows } = await db.query(
    'SELECT name FROM "organization" WHERE id = $1',
    [orgId],
  );
  return rows[0]?.name ?? '';
}

export async function memberCountOf(
  orgId: string,
  db: Pool = pool,
): Promise<number> {
  const { rows } = await db.query(
    'SELECT count(*)::int AS n FROM "member" WHERE "organizationId" = $1',
    [orgId],
  );
  return rows[0].n;
}

/** The plugin's member row id, which its remove-member route wants. */
export async function memberIdOf(
  userId: string,
  orgId: string,
  db: Pool = pool,
): Promise<string | null> {
  const { rows } = await db.query(
    `SELECT id FROM "member" WHERE "userId" = $1 AND "organizationId" = $2`,
    [userId, orgId],
  );
  return rows[0]?.id ?? null;
}

export async function allowlistOf(
  teamId: string,
  db: Pool = pool,
): Promise<{ userId: string }[]> {
  const { rows } = await db.query(
    `SELECT "userId" FROM "teamMember" WHERE "teamId" = $1 ORDER BY "createdAt"`,
    [teamId],
  );
  return rows;
}

/** GET /boards/:id/allowlist's full member rows (name/email/role), not just
 * ids — `role` comes from the org's own `member` row, since a team row
 * carries none of its own. `orgId` is the board's org, always known by the
 * caller (BoardRow#org_id) — a second query, not a join guess. */
export async function allowlistMembersOf(
  teamId: string,
  orgId: string,
  db: Pool = pool,
): Promise<MemberListed[]> {
  const { rows } = await db.query(
    `SELECT tm."userId", u.email, u.name, m.role FROM "teamMember" tm
     JOIN "user" u ON u.id = tm."userId"
     JOIN "member" m ON m."userId" = tm."userId" AND m."organizationId" = $2
     WHERE tm."teamId" = $1
     ORDER BY u.name`,
    [teamId, orgId],
  );
  return rows;
}

export type AccountListed = {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  groups: number;
};

/** Every account on the site, newest first, with how many groups each is
 * in. Read only after access/index.ts#userForOperating has passed. */
export async function accountsForOperating(
  db: Pool = pool,
): Promise<AccountListed[]> {
  const { rows } = await db.query(
    `SELECT u.id, u.name, u.email, u."createdAt" AS created_at,
            (SELECT count(*)::int FROM "member" m WHERE m."userId" = u.id)
              AS groups
     FROM "user" u ORDER BY u."createdAt" DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    createdAt: new Date(r.created_at).toISOString(),
    groups: r.groups,
  }));
}
