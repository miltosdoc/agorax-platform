/**
 * MCP OAuth sign-in (docs/MCP.md, "Connecting with OAuth") — no database.
 *
 * Pinned here: which redirect URIs a client may register and how they are
 * matched, PKCE S256, the resource indicator, registration validation, and
 * that consents and codes are single-use, bound to their member/client and
 * expire.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../server/db', () => ({ db: {}, pool: {} }));

import {
  CODE_TTL_MS, CONSENT_TTL_MS, RegistrationError, clientSecretOk, escapeHtml, holdConsent,
  isAllowedRedirectUri, issueCode, parseRegistration, pkceMatches, redeemCode, redirectUriMatches,
  redirectWith, resourceMatches, takeConsent, type AuthorizationRequest,
} from '../../server/mcp/oauth';

const verifier = 'a'.repeat(20) + '-._~' + 'B'.repeat(30);
const challenge = createHash('sha256').update(verifier).digest('base64url');

const request: AuthorizationRequest = {
  clientId: 'mcpc_' + 'x'.repeat(24),
  clientName: 'Claude',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  codeChallenge: challenge,
  state: 's1',
};

describe('redirect URIs', () => {
  it('allows https, loopback http and app schemes', () => {
    expect(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:33418/callback')).toBe(true);
    expect(isAllowedRedirectUri('http://127.0.0.1:5000/cb')).toBe(true);
    expect(isAllowedRedirectUri('http://[::1]:5000/cb')).toBe(true);
    expect(isAllowedRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(true);
  });

  it('refuses plain http elsewhere, script schemes and fragments', () => {
    expect(isAllowedRedirectUri('http://evil.example/cb')).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
    expect(isAllowedRedirectUri('data:text/html,hi')).toBe(false);
    expect(isAllowedRedirectUri('https://claude.ai/cb#frag')).toBe(false);
    expect(isAllowedRedirectUri('not a url')).toBe(false);
    expect(isAllowedRedirectUri(42)).toBe(false);
  });

  it('matches exactly, except a loopback port', () => {
    const registered = ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:1234/callback'];
    expect(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(redirectUriMatches(registered, 'https://claude.ai/api/mcp/auth_callback/')).toBe(false);
    expect(redirectUriMatches(registered, 'https://evil.example/api/mcp/auth_callback')).toBe(false);
    expect(redirectUriMatches(registered, 'http://localhost:9999/callback')).toBe(true);
    expect(redirectUriMatches(registered, 'http://localhost:9999/other')).toBe(false);
    expect(redirectUriMatches(registered, 'http://127.0.0.1:1234/callback')).toBe(false);
  });
});

describe('PKCE and resource', () => {
  it('accepts the right verifier only', () => {
    expect(pkceMatches(verifier, challenge)).toBe(true);
    expect(pkceMatches(verifier + 'x', challenge)).toBe(false);
    expect(pkceMatches('short', challenge)).toBe(false);
    expect(pkceMatches(undefined, challenge)).toBe(false);
  });

  it('takes no resource, or this endpoint with or without a trailing slash', () => {
    expect(resourceMatches(undefined, 'https://a.example/mcp')).toBe(true);
    expect(resourceMatches('https://a.example/mcp/', 'https://a.example/mcp')).toBe(true);
    expect(resourceMatches('https://b.example/mcp', 'https://a.example/mcp')).toBe(false);
  });
});

describe('registration', () => {
  it('defaults to a public client with a cleaned name', () => {
    const parsed = parseRegistration({ redirect_uris: ['https://claude.ai/cb', 'https://claude.ai/cb'], client_name: ' Claude\n' });
    expect(parsed).toEqual({ name: 'Claude', redirectUris: ['https://claude.ai/cb'], authMethod: 'none' });
    expect(parseRegistration({ redirect_uris: ['https://x.example/cb'] }).name).toBe('AI assistant');
  });

  it('refuses bad metadata with the RFC 7591 error code', () => {
    const code = (body: unknown) => {
      try { parseRegistration(body); return 'ok'; } catch (e) { return (e as RegistrationError).code; }
    };
    expect(code({})).toBe('invalid_redirect_uri');
    expect(code({ redirect_uris: ['http://evil.example/cb'] })).toBe('invalid_redirect_uri');
    expect(code({ redirect_uris: ['https://x.example/cb'], token_endpoint_auth_method: 'private_key_jwt' })).toBe('invalid_client_metadata');
    expect(code({ redirect_uris: ['https://x.example/cb'], grant_types: ['client_credentials'] })).toBe('invalid_client_metadata');
    expect(code({ redirect_uris: ['https://x.example/cb'], grant_types: ['authorization_code', 'refresh_token'] })).toBe('ok');
  });

  it('checks a confidential client\'s secret, and lets a public one through', () => {
    const hash = createHash('sha256').update('mcps_secret').digest('hex');
    const confidential = { clientSecretHash: hash } as any;
    expect(clientSecretOk(confidential, 'mcps_secret')).toBe(true);
    expect(clientSecretOk(confidential, 'wrong')).toBe(false);
    expect(clientSecretOk(confidential, undefined)).toBe(false);
    expect(clientSecretOk({ clientSecretHash: null } as any, undefined)).toBe(true);
  });
});

describe('consent', () => {
  it('is taken once, by the member it was shown to', () => {
    const id = holdConsent(7, request);
    expect(takeConsent(id, 8)).toBeNull();
    expect(takeConsent(id, 7)).toEqual(request);
    expect(takeConsent(id, 7)).toBeNull();
  });

  it('expires', () => {
    const now = Date.now();
    const id = holdConsent(7, request, now);
    expect(takeConsent(id, 7, now + CONSENT_TTL_MS + 1)).toBeNull();
  });
});

describe('authorization codes', () => {
  const params = { clientId: request.clientId, redirectUri: request.redirectUri, codeVerifier: verifier };

  it('redeem once for the member who consented', () => {
    const code = issueCode(7, request);
    expect(redeemCode(code, params)).toEqual({ ok: true, userId: 7 });
    expect(redeemCode(code, params).ok).toBe(false);
  });

  it('are burnt by a wrong attempt', () => {
    const code = issueCode(7, request);
    expect(redeemCode(code, { ...params, codeVerifier: 'z'.repeat(43) }).ok).toBe(false);
    expect(redeemCode(code, params).ok).toBe(false);
  });

  it('are bound to the client and redirect URI', () => {
    expect(redeemCode(issueCode(7, request), { ...params, clientId: 'mcpc_' + 'y'.repeat(24) }).ok).toBe(false);
    expect(redeemCode(issueCode(7, request), { ...params, redirectUri: 'https://claude.ai/other' }).ok).toBe(false);
  });

  it('expire', () => {
    const now = Date.now();
    const code = issueCode(7, request, now);
    expect(redeemCode(code, params, now + CODE_TTL_MS + 1).ok).toBe(false);
  });
});

describe('helpers', () => {
  it('keeps the redirect URI\'s own query and adds the answer', () => {
    expect(redirectWith('https://a.example/cb?x=1', { code: 'c', state: 's&t', iss: undefined }))
      .toBe('https://a.example/cb?x=1&code=c&state=s%26t');
  });

  it('escapes HTML', () => {
    expect(escapeHtml('<b a="1">\'&')).toBe('&lt;b a=&quot;1&quot;&gt;&#39;&amp;');
  });
});
