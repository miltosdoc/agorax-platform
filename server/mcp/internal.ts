/**
 * How an MCP tool acts as a member: by calling the platform's own HTTP API.
 *
 * Every rule the platform enforces lives in its route handlers — who may
 * propose, what a community allows for each kind of vote, how long a text
 * may be, the consent gate. A tool that wrote to the database itself would
 * have to repeat those rules and would drift from them. So a tool makes the
 * same request the web client makes, over loopback, and the route handler
 * answers it exactly as it would answer the member's browser.
 *
 * The request is recognised by a secret that is generated when the process
 * starts, lives only in its memory and never leaves the machine: it is sent
 * to 127.0.0.1 and nowhere else. A request that carries it runs as the user
 * id it names. Nothing outside this process can produce that header, and
 * the only code here that sends it is `callApi`, on behalf of a member whose
 * MCP token was just verified.
 */
import { randomBytes, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { storage } from '../storage';
import { mayUseMcp } from './access';

const SECRET = randomBytes(32).toString('hex');
const SECRET_HEADER = 'x-agorax-mcp-secret';
const USER_HEADER = 'x-agorax-mcp-user';

/** A fixed pair for the double-submit CSRF check; there is no browser here. */
const CSRF_TOKEN = randomBytes(32).toString('hex');

/**
 * What a tool may never reach, whatever it asks for: casting ballots (a
 * vote is the member's own act, and the anonymous ballot's privacy depends
 * on requests not being linkable to one), platform administration, and the
 * token endpoints themselves.
 */
const FORBIDDEN_PATHS: RegExp[] = [
  /^\/api\/mcp\//,
  /^\/api\/admin\//,
  /^\/api\/proposals\/\d+\/(vote|blind-sign|blind-key|anonymous-vote)$/,
  /^\/api\/communities\/\d+\/removal-votes\/\d+\/ballot$/,
  /^\/api\/panel\//,
  /^\/api\/surveys\/\d+\/respond$/,
];

function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function secretMatches(provided: unknown): boolean {
  if (typeof provided !== 'string' || provided.length !== SECRET.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(SECRET));
}

/**
 * Runs after the session middleware. A request carrying the process secret
 * becomes the member it names; every other request passes through untouched.
 */
export async function mcpInternalAuth(req: Request, res: Response, next: NextFunction) {
  const provided = req.headers[SECRET_HEADER];
  if (provided === undefined) return next();
  // The header is never legitimate from outside, so anything that carries it
  // and fails a check is refused outright rather than treated as anonymous.
  if (!secretMatches(provided) || !isLoopback(req.socket.remoteAddress)) {
    return res.status(403).json({ message: 'Forbidden' });
  }
  if (FORBIDDEN_PATHS.some((rx) => rx.test(req.path))) {
    return res.status(403).json({ message: 'Not available through MCP' });
  }
  const userId = Number(req.headers[USER_HEADER]);
  const user = Number.isInteger(userId) ? await storage.getUser(userId) : undefined;
  if (!user || !mayUseMcp(user)) {
    return res.status(401).json({ message: 'Authentication required' });
  }
  (req as any).user = user;
  (req as any).viaMcp = true;
  next();
}

export interface ApiResult {
  status: number;
  ok: boolean;
  /** Parsed JSON when the response was JSON, otherwise the text. */
  data: any;
}

export interface ApiCallOptions {
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Sent as JSON. */
  json?: unknown;
  /** Sent as-is (uploads). */
  body?: Buffer;
  headers?: Record<string, string>;
}

function baseUrl(): string {
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  return `http://127.0.0.1:${port}`;
}

/** Make one API request as `userId`. Never throws on an HTTP error status. */
export async function callApi(
  userId: number,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  options: ApiCallOptions = {},
): Promise<ApiResult> {
  const url = new URL(path, baseUrl());
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {
    [SECRET_HEADER]: SECRET,
    [USER_HEADER]: String(userId),
    cookie: `agorax_csrf=${CSRF_TOKEN}`,
    'x-csrf-token': CSRF_TOKEN,
    accept: 'application/json',
    ...(options.headers ?? {}),
  };
  let body: BodyInit | undefined;
  if (options.body) {
    body = options.body as unknown as BodyInit;
  } else if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  const response = await fetch(url, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  let data: any = text;
  if ((response.headers.get('content-type') ?? '').includes('application/json')) {
    try { data = JSON.parse(text); } catch { /* keep the text */ }
  }
  return { status: response.status, ok: response.ok, data };
}
