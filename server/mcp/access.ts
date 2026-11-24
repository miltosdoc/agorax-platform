/**
 * Who may use the MCP endpoint, and the tokens they use it with.
 *
 * MCP_ACCESS decides who:
 *   admin  (default) platform administrators only
 *   all    every member
 *   off    nobody; /mcp answers 404
 *
 * The rule is checked every time a token is presented, not only when it is
 * made — so narrowing MCP_ACCESS, or an account losing its admin flag, takes
 * effect on the very next request.
 */
import { createHash, randomBytes } from 'crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { mcpTokens, users, type User } from '@shared/schema';

export const TOKEN_PREFIX = 'agx_';
const TOKEN_PATTERN = /^agx_[A-Za-z0-9_-]{43}$/;
export const MAX_TOKENS_PER_USER = 10;
export const TOKEN_NAME_MAX = 80;

export type McpAccessMode = 'admin' | 'all' | 'off';

export function mcpAccessMode(): McpAccessMode {
  const raw = (process.env.MCP_ACCESS ?? 'admin').trim().toLowerCase();
  return raw === 'all' || raw === 'off' ? raw : 'admin';
}

/** May this account use MCP at all, under the current mode? */
export function mayUseMcp(user: Pick<User, 'isAdmin' | 'accountStatus'> | undefined | null): boolean {
  if (!user || user.accountStatus === 'banned') return false;
  const mode = mcpAccessMode();
  if (mode === 'off') return false;
  return mode === 'all' || user.isAdmin === true;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Make a token. The returned `token` is the only time it exists in clear. */
export async function createToken(userId: number, name: string, oauthClientId?: string) {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const [row] = await db.insert(mcpTokens).values({
    userId,
    name,
    tokenHash: hashToken(token),
    tokenPrefix: token.slice(0, 10),
    oauthClientId: oauthClientId ?? null,
  }).returning();
  return { token, row };
}

/**
 * Revoke the member's live tokens that an OAuth client obtained earlier, so
 * signing in again replaces the old token instead of piling up new ones.
 */
export async function revokeOauthTokens(userId: number, oauthClientId: string): Promise<number> {
  const rows = await db.update(mcpTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpTokens.userId, userId), eq(mcpTokens.oauthClientId, oauthClientId), isNull(mcpTokens.revokedAt)))
    .returning({ id: mcpTokens.id });
  return rows.length;
}

export async function listTokens(userId: number) {
  return db.select({
    id: mcpTokens.id,
    name: mcpTokens.name,
    tokenPrefix: mcpTokens.tokenPrefix,
    createdAt: mcpTokens.createdAt,
    lastUsedAt: mcpTokens.lastUsedAt,
  }).from(mcpTokens)
    .where(and(eq(mcpTokens.userId, userId), isNull(mcpTokens.revokedAt)))
    .orderBy(desc(mcpTokens.createdAt));
}

/** Revoke one of the member's own tokens. False when it is not theirs. */
export async function revokeToken(userId: number, tokenId: number): Promise<boolean> {
  const rows = await db.update(mcpTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpTokens.id, tokenId), eq(mcpTokens.userId, userId), isNull(mcpTokens.revokedAt)))
    .returning({ id: mcpTokens.id });
  return rows.length > 0;
}

/** At most one "last used" write per token per minute. */
const lastTouch = new Map<number, number>();

/**
 * The member a presented token belongs to, or null — for an unknown or
 * revoked token, and equally for a valid one whose owner may not use MCP.
 */
export async function userForToken(token: string): Promise<User | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const [row] = await db.select({ tokenId: mcpTokens.id, user: users })
    .from(mcpTokens)
    .innerJoin(users, eq(users.id, mcpTokens.userId))
    .where(and(eq(mcpTokens.tokenHash, hashToken(token)), isNull(mcpTokens.revokedAt)));
  if (!row || !mayUseMcp(row.user)) return null;

  const now = Date.now();
  if (now - (lastTouch.get(row.tokenId) ?? 0) > 60_000) {
    lastTouch.set(row.tokenId, now);
    void db.update(mcpTokens).set({ lastUsedAt: new Date(now) })
      .where(eq(mcpTokens.id, row.tokenId)).catch(() => { /* bookkeeping only */ });
  }
  return row.user;
}

/** The token in an Authorization header, or null. */
export function bearerToken(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}
