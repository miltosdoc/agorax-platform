/**
 * MCP OAuth Router — the sign-in that lets claude.ai and other assistants
 * connect without a pasted token (server/mcp/oauth.ts has the why).
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp]    RFC 9728
 *   GET  /.well-known/oauth-authorization-server[/mcp]  RFC 8414
 *   POST /oauth/register     dynamic client registration (RFC 7591)
 *   GET  /oauth/authorize    consent page (signs the member in first)
 *   POST /oauth/authorize    the member's answer
 *   POST /oauth/token        code + PKCE verifier → access token
 *
 * Registered from registerMcpRoutes, so it is off whenever MCP is.
 */
import type { Express, Request, Response } from 'express';
import type { McpOauthClient, User } from '@shared/schema';
import { MAX_TOKENS_PER_USER, createToken, listTokens, mayUseMcp, mcpAccessMode, revokeOauthTokens } from '../mcp/access';
import {
  RegistrationError, clientSecretOk, escapeHtml, getClient, holdConsent, isValidCodeChallenge,
  issueCode, redeemCode, redirectUriMatches, redirectWith, registerClient, resourceMatches, takeConsent,
  type AuthorizationRequest,
} from '../mcp/oauth';
import { storage } from '../storage';
import { rateLimit } from '../utils/rate-limiter';
import { logger } from '../utils/logger';

function baseUrl(req: Request): string {
  return (process.env.APP_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}

export function protectedResourceMetadataUrl(req: Request): string {
  return `${baseUrl(req)}/.well-known/oauth-protected-resource/mcp`;
}

const registerLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  maxRequests: 30,
  keyGenerator: (req) => `mcp-oauth-register:${req.ip || 'unknown'}`,
});
const tokenLimit = rateLimit({
  windowMs: 60 * 1000,
  maxRequests: 30,
  keyGenerator: (req) => `mcp-oauth-token:${req.ip || 'unknown'}`,
});
const authorizeLimit = rateLimit({
  windowMs: 60 * 1000,
  maxRequests: 60,
  keyGenerator: (req) => `mcp-oauth-authorize:${req.ip || 'unknown'}`,
});

// ── Pages ────────────────────────────────────────────────────────────────

function page(res: Response, status: number, title: string, body: string) {
  res.status(status);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(`<!DOCTYPE html>
<html lang="el">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · AgoraX</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --text:#111827; --muted:#4b5563; --line:#e5e7eb; --accent:#1d4ed8; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --card:#181b22; --text:#f3f4f6; --muted:#a1a1aa; --line:#2a2f3a; --accent:#3b82f6; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px;
         background:var(--bg); color:var(--text); font:16px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width:100%; max-width:30rem; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:28px 24px; }
  h1 { font-size:1.3rem; margin:0 0 .75rem; line-height:1.3; }
  p, li { color:var(--muted); margin:.5rem 0; }
  ul { padding-left:1.2rem; margin:.75rem 0 1.25rem; }
  .en { font-size:.875rem; }
  .who { color:var(--text); font-weight:600; }
  .actions { display:flex; gap:12px; margin-top:1.5rem; flex-wrap:wrap; }
  button, a.btn { flex:1; min-width:8rem; padding:.8rem 1rem; border-radius:10px; font-size:1rem; font-weight:600;
                  cursor:pointer; text-align:center; text-decoration:none; border:1px solid var(--line); background:transparent; color:var(--text); }
  button.allow { background:var(--accent); border-color:var(--accent); color:#fff; }
  .small { font-size:.8rem; margin-top:1.25rem; word-break:break-all; }
  code { font-size:.85em; }
</style>
</head>
<body><main>${body}</main></body>
</html>`);
}

function errorPage(res: Response, status: number, el: string, en: string) {
  page(res, status, 'Σφάλμα σύνδεσης', `
    <h1>Η σύνδεση δεν μπορεί να γίνει</h1>
    <p>${escapeHtml(el)}</p>
    <p class="en">${escapeHtml(en)}</p>`);
}

function consentPage(res: Response, user: User, request: AuthorizationRequest, consentId: string) {
  const who = escapeHtml(user.name || user.username);
  const handle = escapeHtml(user.username);
  const app = escapeHtml(request.clientName);
  let returnHost = request.redirectUri;
  try { returnHost = new URL(request.redirectUri).host || new URL(request.redirectUri).protocol; } catch { /* shown as is */ }
  page(res, 200, 'Σύνδεση βοηθού', `
    <h1>Το «${app}» ζητά να ενεργεί ως εσείς στην AgoraX</h1>
    <p>Συνδεδεμένοι ως <span class="who">${who}</span> (@${handle}).</p>
    <p class="en">“${app}” wants to act as you on AgoraX.</p>
    <ul>
      <li>Να διαβάζει τις ομάδες, τα θέματα, το νήμα και τη βιβλιοθήκη σας.</li>
      <li>Να δημιουργεί και να επεξεργάζεται προτάσεις, αναρτήσεις και σχόλια στο όνομά σας.</li>
      <li>Δεν μπορεί να ψηφίσει ούτε να κάνει ενέργειες διαχείρισης της πλατφόρμας.</li>
    </ul>
    <p class="en">It can read your communities, proposals, forum and library, and create or edit
      proposals, posts and comments in your name. It cannot vote or administer the platform.</p>
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="consent" value="${escapeHtml(consentId)}">
      <div class="actions">
        <button type="submit" name="decision" value="deny">Άρνηση · Deny</button>
        <button type="submit" name="decision" value="allow" class="allow">Αποδοχή · Allow</button>
      </div>
    </form>
    <p class="small">Μετά επιστρέφετε στο / You return to: <code>${escapeHtml(returnHost)}</code><br>
      Ανάκληση οποτεδήποτε στο / Revoke any time at <code>/settings/mcp</code></p>`);
}

// ── Token endpoint helpers ───────────────────────────────────────────────

function tokenError(res: Response, status: number, error: string, description: string) {
  res.status(status).setHeader('Cache-Control', 'no-store');
  if (status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="agorax-mcp-oauth"');
  res.json({ error, error_description: description });
}

/** client_id / client_secret from HTTP Basic or the form body. */
function clientCredentials(req: Request): { clientId?: string; clientSecret?: string } {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Basic\s+/i.test(header)) {
    try {
      const decoded = Buffer.from(header.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx > 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, idx)),
          clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
        };
      }
    } catch { /* fall through to the body */ }
  }
  const body = req.body ?? {};
  return {
    clientId: typeof body.client_id === 'string' ? body.client_id : undefined,
    clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
  };
}

// ── Routes ───────────────────────────────────────────────────────────────

export function registerMcpOAuthRoutes(app: Express): void {
  const off = (res: Response) => res.status(404).json({ message: 'Not found' });

  const protectedResource = (req: Request, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    const base = baseUrl(req);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp'],
      resource_name: 'AgoraX',
      resource_documentation: `${base}/settings/mcp/guide`,
    });
  };
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  const authorizationServer = (req: Request, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    const base = baseUrl(req);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['mcp'],
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${base}/settings/mcp/guide`,
    });
  };
  app.get('/.well-known/oauth-authorization-server', authorizationServer);
  app.get('/.well-known/oauth-authorization-server/mcp', authorizationServer);
  // Not an OpenID provider. Without this the SPA would answer with HTML and
  // a client probing for OIDC would choke on it instead of moving on.
  app.get(['/.well-known/openid-configuration', '/.well-known/openid-configuration/mcp'],
    (_req, res) => res.status(404).json({ error: 'not_found' }));

  // ── Registration ───────────────────────────────────────────────────────
  app.post('/oauth/register', registerLimit, async (req: Request, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { client, clientSecret, authMethod } = await registerClient(req.body);
      logger.info('[mcp-oauth] client registered', { clientId: client.clientId, name: client.clientName });
      res.status(201).json({
        client_id: client.clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: Math.floor(new Date(client.createdAt).getTime() / 1000),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: authMethod,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        scope: 'mcp',
      });
    } catch (err: any) {
      if (err instanceof RegistrationError) {
        return res.status(400).json({ error: err.code, error_description: err.message });
      }
      logger.error('[mcp-oauth] registration failed', { err: err?.message });
      res.status(500).json({ error: 'server_error' });
    }
  });

  // ── Authorization ──────────────────────────────────────────────────────
  app.get('/oauth/authorize', authorizeLimit, async (req: any, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    const q = req.query as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

    let client: McpOauthClient | null;
    try {
      client = await getClient(q.client_id);
    } catch (err: any) {
      logger.error('[mcp-oauth] client lookup failed', { err: err?.message });
      return errorPage(res, 500, 'Προσωρινό σφάλμα. Δοκιμάστε ξανά.', 'Temporary error. Please try again.');
    }
    if (!client) {
      return errorPage(res, 400,
        'Ο βοηθός δεν είναι καταχωρημένος. Αφαιρέστε τη σύνδεση από τον βοηθό και προσθέστε την ξανά.',
        'Unknown client. Remove the connector from your assistant and add it again.');
    }
    // Until the redirect URI is known to be the client's own, errors are
    // shown here, never sent anywhere (RFC 6749 §4.1.2.1).
    const registered = client.redirectUris;
    const redirectUri = str(q.redirect_uri) ?? (registered.length === 1 ? registered[0] : undefined);
    if (!redirectUri || !redirectUriMatches(registered, redirectUri)) {
      return errorPage(res, 400,
        'Η διεύθυνση επιστροφής δεν ταιριάζει με αυτή που δήλωσε ο βοηθός.',
        'The redirect URI does not match the one the client registered.');
    }
    const state = str(q.state);
    const back = (error: string, description: string) =>
      res.redirect(302, redirectWith(redirectUri, { error, error_description: description, state, iss: baseUrl(req) }));

    if (q.response_type !== 'code') return back('unsupported_response_type', 'only response_type=code is supported');
    if (q.code_challenge_method !== 'S256' || !isValidCodeChallenge(q.code_challenge)) {
      return back('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    if (!resourceMatches(q.resource, `${baseUrl(req)}/mcp`)) {
      return back('invalid_target', 'resource must be this server\'s MCP endpoint');
    }

    if (!req.isAuthenticated?.() || !req.user) {
      return res.redirect(302, `/auth?returnTo=${encodeURIComponent(req.originalUrl)}`);
    }
    const user = req.user as User;
    if (!mayUseMcp(user)) {
      return page(res, 403, 'Δεν επιτρέπεται', `
        <h1>Ο λογαριασμός σας δεν μπορεί να συνδέσει βοηθό</h1>
        <p>Η σύνδεση βοηθών τεχνητής νοημοσύνης είναι προς το παρόν ανοιχτή μόνο στους διαχειριστές της πλατφόρμας.</p>
        <p class="en">Connecting AI assistants is currently open to platform administrators only.</p>
        <div class="actions"><a class="btn" href="${escapeHtml(redirectWith(redirectUri, { error: 'access_denied', state, iss: baseUrl(req) }))}">Επιστροφή · Go back</a></div>`);
    }

    const request: AuthorizationRequest = {
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUri,
      codeChallenge: q.code_challenge as string,
      state,
      resource: str(q.resource),
    };
    consentPage(res, user, request, holdConsent(user.id, request));
  });

  app.post('/oauth/authorize', authorizeLimit, async (req: any, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    // SameSite=Lax keeps the session cookie off a cross-site POST, and the
    // consent id is only ever shown to this member: together they make the
    // form unforgeable from another site.
    if (!req.isAuthenticated?.() || !req.user) {
      return errorPage(res, 401, 'Η συνεδρία σας έληξε. Ξεκινήστε τη σύνδεση ξανά από τον βοηθό.',
        'Your session ended. Start the connection again from your assistant.');
    }
    const user = req.user as User;
    const request = takeConsent(req.body?.consent, user.id);
    if (!request) {
      return errorPage(res, 400, 'Το αίτημα έληξε ή χρησιμοποιήθηκε ήδη. Ξεκινήστε τη σύνδεση ξανά από τον βοηθό.',
        'This request expired or was already used. Start the connection again from your assistant.');
    }
    const iss = baseUrl(req);
    if (req.body?.decision !== 'allow') {
      return res.redirect(303, redirectWith(request.redirectUri, { error: 'access_denied', state: request.state, iss }));
    }
    if (!mayUseMcp(user)) {
      return res.redirect(303, redirectWith(request.redirectUri, { error: 'access_denied', state: request.state, iss }));
    }
    const code = issueCode(user.id, request);
    logger.info('[mcp-oauth] consent given', { userId: user.id, clientId: request.clientId });
    res.redirect(303, redirectWith(request.redirectUri, { code, state: request.state, iss }));
  });

  // ── Token ──────────────────────────────────────────────────────────────
  app.post('/oauth/token', tokenLimit, async (req: Request, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    const body = req.body ?? {};
    try {
      if (body.grant_type !== 'authorization_code') {
        return tokenError(res, 400, 'unsupported_grant_type', 'only authorization_code is supported');
      }
      const { clientId, clientSecret } = clientCredentials(req);
      const client = await getClient(clientId);
      if (!client || !clientSecretOk(client, clientSecret)) {
        return tokenError(res, 401, 'invalid_client', 'unknown client or wrong credentials');
      }
      if (!resourceMatches(body.resource, `${baseUrl(req)}/mcp`)) {
        return tokenError(res, 400, 'invalid_target', 'resource must be this server\'s MCP endpoint');
      }
      const redeemed = redeemCode(body.code, {
        clientId: client.clientId,
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
      });
      if (!redeemed.ok) return tokenError(res, 400, redeemed.error, redeemed.description);

      const user = await storage.getUser(redeemed.userId);
      if (!user || !mayUseMcp(user)) return tokenError(res, 400, 'invalid_grant', 'this account may not use MCP');

      await revokeOauthTokens(user.id, client.clientId);
      if ((await listTokens(user.id)).length >= MAX_TOKENS_PER_USER) {
        return tokenError(res, 400, 'invalid_grant',
          `this account already has ${MAX_TOKENS_PER_USER} MCP tokens; revoke one at /settings/mcp`);
      }
      const { token } = await createToken(user.id, `${client.clientName} (OAuth)`.slice(0, 80), client.clientId);
      logger.info('[mcp-oauth] token issued', { userId: user.id, clientId: client.clientId });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.json({ access_token: token, token_type: 'Bearer', scope: 'mcp' });
    } catch (err: any) {
      logger.error('[mcp-oauth] token request failed', { err: err?.message });
      tokenError(res, 500, 'server_error', 'the token could not be issued');
    }
  });
}
