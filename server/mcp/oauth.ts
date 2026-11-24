/**
 * OAuth 2.1 sign-in for the MCP endpoint — what claude.ai, Claude Desktop's
 * connectors and other assistants use instead of a pasted token.
 *
 * The flow, as the MCP authorization spec lays it out:
 *   1. the assistant calls /mcp without a token and gets 401 with a link to
 *      /.well-known/oauth-protected-resource, which names this server as its
 *      own authorization server;
 *   2. it reads /.well-known/oauth-authorization-server and registers itself
 *      at /oauth/register (RFC 7591);
 *   3. it sends the member to /oauth/authorize (PKCE S256 required). The
 *      member signs in as usual, sees a consent page and allows it;
 *   4. it trades the one-time code at /oauth/token for an access token.
 *
 * The access token is an ordinary mcp_tokens row: it shows up at
 * /settings/mcp, is revoked there, and is subject to MCP_ACCESS on every
 * request like any other token. It does not expire, so there is no refresh
 * token. Signing in again with the same client replaces the old token.
 *
 * Codes and pending consents live in this process's memory: they last
 * minutes and a restart only means signing in again.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { mcpOauthClients, type McpOauthClient } from '@shared/schema';

export const CODE_TTL_MS = 10 * 60 * 1000;
export const CONSENT_TTL_MS = 15 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;
const CLIENT_NAME_MAX = 100;

const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// ── Redirect URIs ──────────────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:']);

/**
 * May a client register this redirect URI? https anywhere; plain http only to
 * the member's own machine (a CLI's local callback); or an app's own scheme
 * such as cursor:// (RFC 8252 §7.1). Never a fragment.
 */
export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2000) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || value.includes('#')) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  if (FORBIDDEN_SCHEMES.has(url.protocol)) return false;
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * Does a redirect_uri in a request match one the client registered? Exactly,
 * except that a loopback callback may come back on another port (RFC 8252
 * §7.3: the port is picked when the CLI starts listening).
 */
export function redirectUriMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let url: URL;
  try { url = new URL(given); } catch { return false; }
  if (url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname)) return false;
  return registered.some((r) => {
    try {
      const reg = new URL(r);
      return reg.protocol === 'http:' && reg.hostname === url.hostname
        && reg.pathname === url.pathname && reg.search === url.search;
    } catch { return false; }
  });
}

// ── PKCE ───────────────────────────────────────────────────────────────────

const PKCE_VALUE = /^[A-Za-z0-9\-._~]{43,128}$/;

export function isValidCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && PKCE_VALUE.test(value);
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) === challenge. */
export function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !PKCE_VALUE.test(verifier)) return false;
  const computed = createHash('sha256').update(verifier).digest('base64url');
  return safeEqual(computed, challenge);
}

// ── Resource indicator (RFC 8707) ──────────────────────────────────────────

/** The resource, if given, must be this server's MCP endpoint. */
export function resourceMatches(resource: unknown, mcpUrl: string): boolean {
  if (resource === undefined || resource === null || resource === '') return true;
  if (typeof resource !== 'string') return false;
  const norm = (u: string) => u.replace(/\/+$/, '');
  return norm(resource) === norm(mcpUrl);
}

// ── Clients (RFC 7591) ─────────────────────────────────────────────────────

export type ClientAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export interface RegistrationResult {
  client: McpOauthClient;
  clientSecret?: string;
  authMethod: ClientAuthMethod;
}

export class RegistrationError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

/** Check a registration request; throws RegistrationError with the RFC 7591 code. */
export function parseRegistration(body: any): { name: string; redirectUris: string[]; authMethod: ClientAuthMethod } {
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    throw new RegistrationError('invalid_redirect_uri', `redirect_uris must list 1–${MAX_REDIRECT_URIS} URIs`);
  }
  for (const uri of uris) {
    if (!isAllowedRedirectUri(uri)) {
      throw new RegistrationError('invalid_redirect_uri', `redirect URI not allowed: ${String(uri).slice(0, 200)}`);
    }
  }
  const requested = body?.token_endpoint_auth_method ?? 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(requested)) {
    throw new RegistrationError('invalid_client_metadata', `token_endpoint_auth_method ${String(requested).slice(0, 50)} is not supported`);
  }
  const grants = body?.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || !grants.includes('authorization_code'))) {
    throw new RegistrationError('invalid_client_metadata', 'grant_types must include authorization_code');
  }
  const rawName = typeof body?.client_name === 'string' ? body.client_name : '';
  // Control characters out; the name is shown to the member on the consent page.
  const name = rawName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, CLIENT_NAME_MAX) || 'AI assistant';
  return { name, redirectUris: [...new Set(uris as string[])], authMethod: requested };
}

export async function registerClient(body: any): Promise<RegistrationResult> {
  const { name, redirectUris, authMethod } = parseRegistration(body);
  const clientId = 'mcpc_' + randomBytes(18).toString('base64url');
  const clientSecret = authMethod === 'none' ? undefined : 'mcps_' + randomBytes(32).toString('base64url');
  const [client] = await db.insert(mcpOauthClients).values({
    clientId,
    clientName: name,
    redirectUris,
    clientSecretHash: clientSecret ? sha256hex(clientSecret) : null,
  }).returning();
  return { client, clientSecret, authMethod };
}

export async function getClient(clientId: unknown): Promise<McpOauthClient | null> {
  if (typeof clientId !== 'string' || !/^mcpc_[A-Za-z0-9_-]{24}$/.test(clientId)) return null;
  const [client] = await db.select().from(mcpOauthClients).where(eq(mcpOauthClients.clientId, clientId));
  return client ?? null;
}

/** A confidential client must present its secret; a public one has none. */
export function clientSecretOk(client: McpOauthClient, secret: unknown): boolean {
  if (!client.clientSecretHash) return true;
  return typeof secret === 'string' && safeEqual(sha256hex(secret), client.clientSecretHash);
}

// ── Authorization requests waiting for the member's consent ────────────────

export interface AuthorizationRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  resource?: string;
}

interface PendingConsent { userId: number; request: AuthorizationRequest; expires: number }
const pendingConsents = new Map<string, PendingConsent>();

/** Remember a request the member is being asked about; the id goes in the form. */
export function holdConsent(userId: number, request: AuthorizationRequest, now = Date.now()): string {
  sweep(now);
  const id = randomBytes(24).toString('base64url');
  pendingConsents.set(id, { userId, request, expires: now + CONSENT_TTL_MS });
  return id;
}

/** Take a pending request back — once, and only for the member it was shown to. */
export function takeConsent(id: unknown, userId: number, now = Date.now()): AuthorizationRequest | null {
  if (typeof id !== 'string') return null;
  const pending = pendingConsents.get(id);
  if (!pending) return null;
  if (pending.userId !== userId) return null;
  pendingConsents.delete(id);
  return pending.expires > now ? pending.request : null;
}

// ── Authorization codes ────────────────────────────────────────────────────

interface IssuedCode { userId: number; clientId: string; redirectUri: string; codeChallenge: string; expires: number }
const codes = new Map<string, IssuedCode>();

export function issueCode(userId: number, request: AuthorizationRequest, now = Date.now()): string {
  sweep(now);
  const code = randomBytes(32).toString('base64url');
  codes.set(sha256hex(code), {
    userId,
    clientId: request.clientId,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    expires: now + CODE_TTL_MS,
  });
  return code;
}

export type CodeRedemption =
  | { ok: true; userId: number }
  | { ok: false; error: 'invalid_grant'; description: string };

/**
 * Redeem a code. It is gone after the first attempt, right or wrong, so a
 * stolen code cannot be tried against several verifiers.
 */
export function redeemCode(
  code: unknown,
  params: { clientId: string; redirectUri: unknown; codeVerifier: unknown },
  now = Date.now(),
): CodeRedemption {
  const fail = (description: string): CodeRedemption => ({ ok: false, error: 'invalid_grant', description });
  if (typeof code !== 'string' || !code) return fail('code is required');
  const key = sha256hex(code);
  const issued = codes.get(key);
  codes.delete(key);
  if (!issued || issued.expires <= now) return fail('the code is invalid, already used or expired');
  if (issued.clientId !== params.clientId) return fail('the code was issued to another client');
  if (params.redirectUri !== undefined && params.redirectUri !== issued.redirectUri) {
    return fail('redirect_uri does not match the authorization request');
  }
  if (!pkceMatches(params.codeVerifier, issued.codeChallenge)) return fail('code_verifier does not match');
  return { ok: true, userId: issued.userId };
}

function sweep(now: number) {
  for (const [k, v] of codes) if (v.expires <= now) codes.delete(k);
  for (const [k, v] of pendingConsents) if (v.expires <= now) pendingConsents.delete(k);
}

/** Where to send the member back to, with the answer in the query. */
export function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
