/**
 * MCP Router — the platform as tools for an AI assistant.
 *
 *   POST /mcp                     the MCP endpoint (Bearer token)
 *   PUT  /mcp/upload/:ticket      single-use upload link made by a tool
 *   GET|POST|DELETE /api/mcp/tokens   a member's own tokens (session)
 *   /.well-known/oauth-*, /oauth/*    OAuth sign-in (routers/mcp-oauth.ts)
 *
 * Who may use any of it is MCP_ACCESS (server/mcp/access.ts): platform
 * administrators only, unless set otherwise. See docs/MCP.md.
 */
import type { Express, Request, Response } from 'express';
import express from 'express';
import { requireAuth } from '../auth';
import {
  MAX_TOKENS_PER_USER, TOKEN_NAME_MAX,
  bearerToken, createToken, listTokens, mayUseMcp, mcpAccessMode, revokeToken, userForToken,
} from '../mcp/access';
import { handleMcpBody } from '../mcp/protocol';
import { consumeUploadTicket, maxBytesFor, peekUploadTicket, storeUpload } from '../mcp/uploads';
import { rateLimit } from '../utils/rate-limiter';
import { logger } from '../utils/logger';
import { protectedResourceMetadataUrl, registerMcpOAuthRoutes } from './mcp-oauth';

/** The origin the client used to reach us (trust proxy is on). */
function requestOrigin(req: Request): string {
  return `${req.protocol}://${req.get('host')}`;
}

function publicUrl(req: Request): string {
  return (process.env.APP_PUBLIC_URL || requestOrigin(req)).replace(/\/+$/, '');
}

// Guessing a 256-bit token is hopeless; this only keeps a broken client
// from hammering the token lookup.
const mcpLimit = rateLimit({
  windowMs: 60 * 1000,
  maxRequests: 240,
  keyGenerator: (req) => `mcp:${req.ip || 'unknown'}`,
});

export function registerMcpRoutes(app: Express): void {
  const off = (res: Response) => res.status(404).json({ message: 'Not found' });

  registerMcpOAuthRoutes(app);

  // ── The MCP endpoint ─────────────────────────────────────────────────────
  app.post('/mcp', mcpLimit, async (req: Request, res: Response) => {
    if (mcpAccessMode() === 'off') return off(res);
    // A browser page on another origin has no business here; a native client
    // sends no Origin at all.
    const origin = req.headers.origin;
    if (origin && origin !== requestOrigin(req) && origin !== publicUrl(req)) {
      return res.status(403).json({ message: 'Origin not allowed' });
    }
    const token = bearerToken(req.headers.authorization);
    const user = token ? await userForToken(token) : null;
    if (!user) {
      // resource_metadata is how an OAuth client (claude.ai) finds the sign-in.
      res.setHeader('WWW-Authenticate',
        `Bearer realm="agorax-mcp", resource_metadata="${protectedResourceMetadataUrl(req)}"`);
      return res.status(401).json({
        jsonrpc: '2.0', id: null,
        error: { code: -32001, message: 'A valid MCP token is required (Authorization: Bearer agx_…), or sign in with OAuth.' },
      });
    }
    try {
      const result = await handleMcpBody(
        { user, publicUrl: publicUrl(req), mcpUrl: `${requestOrigin(req)}/mcp` },
        req.body,
      );
      if (result.body === undefined) return res.status(202).end();
      res.json(result.body);
    } catch (err: any) {
      logger.error('[mcp] request failed', { err: err?.stack ?? String(err) });
      res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
    }
  });

  // No server-initiated stream and no sessions to end.
  const notAllowed = (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ message: 'Use POST' });
  };
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  // ── Upload links ─────────────────────────────────────────────────────────
  // The ticket in the path is the authorisation: made by a tool for one
  // member, one destination, one file, and gone after the first use.
  app.put('/mcp/upload/:ticket',
    mcpLimit,
    (req: Request, res: Response, next) => {
      const pending = mcpAccessMode() === 'off' ? null : peekUploadTicket(req.params.ticket);
      if (!pending) return res.status(404).json({ message: 'This upload link is not valid, was already used, or has expired.' });
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytesFor(pending.kind)) {
        return res.status(413).json({ message: `file too large; ${pending.kind} max is ${Math.round(maxBytesFor(pending.kind) / 1024 / 1024)}MB` });
      }
      next();
    },
    express.raw({ type: () => true, limit: '120mb' }),
    async (req: Request, res: Response) => {
      const buffer = req.body;
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        // Nothing arrived, so the link is still good for a second try.
        return res.status(400).json({ message: 'Send the file as the request body (curl -T <file> <url>).' });
      }
      const ticket = consumeUploadTicket(req.params.ticket);
      if (!ticket) return res.status(404).json({ message: 'This upload link is not valid, was already used, or has expired.' });
      try {
        const stored = await storeUpload(ticket, buffer);
        res.status(stored.status).json(stored.data);
      } catch (err: any) {
        logger.error('[mcp] upload failed', { err: err?.message });
        res.status(500).json({ message: 'upload failed' });
      }
    });

  // ── A member's own tokens ────────────────────────────────────────────────
  // Session only: a token cannot be used to mint or revoke tokens.
  const requireMcpAccess = (req: any, res: Response, next: () => void) => {
    if (req.viaMcp) return res.status(403).json({ message: 'Not available through MCP' });
    if (!mayUseMcp(req.user)) return res.status(403).json({ message: 'MCP access is not enabled for this account' });
    next();
  };

  // Whether to show the member the MCP section at all.
  app.get('/api/mcp/status', requireAuth, (req: any, res) => {
    res.json({
      enabled: !req.viaMcp && mayUseMcp(req.user),
      endpoint: `${publicUrl(req)}/mcp`,
    });
  });

  app.get('/api/mcp/tokens', requireAuth, requireMcpAccess, async (req: any, res) => {
    try {
      res.json({ tokens: await listTokens(req.user.id), endpoint: `${publicUrl(req)}/mcp` });
    } catch (err: any) {
      logger.error('[mcp] list tokens failed', { err: err?.message });
      res.status(500).json({ message: 'Failed to load tokens' });
    }
  });

  app.post('/api/mcp/tokens', requireAuth, requireMcpAccess, async (req: any, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, TOKEN_NAME_MAX) : '';
      if (!name) return res.status(400).json({ message: 'A name is required' });
      if ((await listTokens(req.user.id)).length >= MAX_TOKENS_PER_USER) {
        return res.status(409).json({ message: `At most ${MAX_TOKENS_PER_USER} tokens; revoke one first` });
      }
      const { token, row } = await createToken(req.user.id, name);
      // The only response that ever carries the token.
      res.status(201).json({
        id: row.id, name: row.name, tokenPrefix: row.tokenPrefix, createdAt: row.createdAt,
        token, endpoint: `${publicUrl(req)}/mcp`,
      });
    } catch (err: any) {
      logger.error('[mcp] create token failed', { err: err?.message });
      res.status(500).json({ message: 'Failed to create token' });
    }
  });

  app.delete('/api/mcp/tokens/:id', requireAuth, requireMcpAccess, async (req: any, res) => {
    try {
      const tokenId = parseInt(req.params.id, 10);
      if (!Number.isInteger(tokenId)) return res.status(400).json({ message: 'Invalid token id' });
      if (!(await revokeToken(req.user.id, tokenId))) return res.status(404).json({ message: 'Token not found' });
      res.json({ success: true });
    } catch (err: any) {
      logger.error('[mcp] revoke token failed', { err: err?.message });
      res.status(500).json({ message: 'Failed to revoke token' });
    }
  });
}
