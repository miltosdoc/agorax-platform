/**
 * The token a member has just created, held in memory so the setup guide can
 * fill its examples with it. Never written to storage: a reload forgets it,
 * like the server, which keeps only the hash.
 */
let fresh: string | null = null;

export function rememberFreshToken(token: string | null): void {
  fresh = token;
}

export function freshToken(): string | null {
  return fresh;
}
