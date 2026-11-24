/**
 * Getting a file from an assistant into a library or onto a proposal.
 *
 * A tool call is JSON, and a model cannot type a video into JSON. So there
 * are three ways in, by size:
 *
 *   text / content_base64   small files written or held by the assistant
 *   source_url              the server fetches a public https URL
 *   an upload link          for a file on the member's own machine: a
 *                           single-use URL that takes one PUT (curl -T)
 *
 * All three end in the same place — the platform's own upload route, called
 * as the member — so the size, type and membership rules are the ones the
 * web form is held to.
 */
import { randomBytes } from 'crypto';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import path from 'path';
import { LIMITS, type Kind } from '../utils/media-rules';
import { callApi, type ApiResult } from './internal';

export type UploadTarget =
  | { type: 'community'; id: number }
  | { type: 'proposal'; id: number };

export interface UploadRequest {
  userId: number;
  target: UploadTarget;
  kind: Kind;
  title: string;
  filename: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.txt': 'text/plain',
  '.apkg': 'application/octet-stream',
};

export function maxBytesFor(kind: Kind): number {
  return LIMITS[kind].maxBytes;
}

/** Hand the bytes to the platform's upload route, as the member. */
export async function storeUpload(request: UploadRequest, buffer: Buffer): Promise<ApiResult> {
  const ext = path.extname(request.filename).toLowerCase();
  const route = request.target.type === 'community'
    ? `/api/communities/${request.target.id}/media`
    : `/api/proposals/${request.target.id}/media`;
  return callApi(request.userId, 'POST', route, {
    query: { kind: request.kind },
    body: buffer,
    headers: {
      'content-type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
      'x-file-name': encodeURIComponent(request.filename),
      'x-media-title': encodeURIComponent(request.title),
    },
  });
}

// ─── Upload links ───────────────────────────────────────────────────────────

const TICKET_TTL_MS = 30 * 60 * 1000;
const MAX_OPEN_TICKETS = 200;
const tickets = new Map<string, UploadRequest & { expires: number }>();

function sweepTickets() {
  const now = Date.now();
  for (const [key, value] of tickets) if (value.expires < now) tickets.delete(key);
}

/** A single-use ticket; whoever holds it may PUT exactly one file. */
export function issueUploadTicket(request: UploadRequest): { ticket: string; expiresAt: Date } {
  sweepTickets();
  if (tickets.size >= MAX_OPEN_TICKETS) throw new Error('Too many upload links are open; use the ones already made or wait for them to expire.');
  const ticket = randomBytes(32).toString('base64url');
  const expires = Date.now() + TICKET_TTL_MS;
  tickets.set(ticket, { ...request, expires });
  return { ticket, expiresAt: new Date(expires) };
}

export function peekUploadTicket(ticket: string): UploadRequest | null {
  const entry = tickets.get(ticket);
  if (!entry || entry.expires < Date.now()) return null;
  return entry;
}

export function consumeUploadTicket(ticket: string): UploadRequest | null {
  const entry = peekUploadTicket(ticket);
  tickets.delete(ticket);
  return entry;
}

// ─── Fetching a URL ─────────────────────────────────────────────────────────

/** Addresses a public URL has no business resolving to. */
export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || b === 0))
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224;
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    return lower === '::' || lower === '::1'
      || lower.startsWith('fc') || lower.startsWith('fd')
      || /^fe[89ab]/.test(lower)
      || lower.startsWith('ff')
      || lower.startsWith('64:ff9b:')
      || lower.startsWith('2001:db8:');
  }
  return true;
}

/**
 * DNS lookup that refuses private addresses. Passed to the request itself,
 * so the address that was checked is the address that is connected to — a
 * hostname cannot answer "public" to a check and "internal" to the socket.
 */
function publicOnlyLookup(hostname: string, options: any, callback: any) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses: any) => {
    if (err) return callback(err);
    const list: Array<{ address: string; family: number }> = Array.isArray(addresses) ? addresses : [addresses];
    if (list.length === 0 || list.some((entry) => isPrivateAddress(entry.address))) {
      return callback(new Error('That address is not reachable from here.'));
    }
    if (options?.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

function fetchOnce(url: URL, maxBytes: number): Promise<{ redirect?: string; buffer?: Buffer; contentDisposition?: string }> {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'GET',
      lookup: publicOnlyLookup,
      headers: { 'user-agent': 'AgoraX-MCP', accept: '*/*' },
      timeout: 30_000,
    }, (response: http.IncomingMessage) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        return resolve({ redirect: response.headers.location });
      }
      if (status !== 200) {
        response.resume();
        return reject(new Error(`The URL answered ${status}.`));
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        request.destroy();
        return reject(new Error(`The file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB allowed.`));
      }
      const chunks: Buffer[] = [];
      let received = 0;
      response.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > maxBytes) {
          request.destroy();
          return reject(new Error(`The file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB allowed.`));
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        contentDisposition: String(response.headers['content-disposition'] ?? ''),
      }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('The URL took too long to answer.')));
    request.on('error', reject);
    request.end();
  });
}

/** Download a public https URL, following at most three redirects. */
export async function fetchPublicUrl(rawUrl: string, maxBytes: number): Promise<{ buffer: Buffer; filename: string | null }> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('source_url is not a valid URL.'); }
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== 'https:') throw new Error('source_url must be an https:// URL.');
    if (url.username || url.password) throw new Error('source_url must not carry credentials.');
    if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(url.hostname.replace(/^\[|\]$/g, ''))) {
      throw new Error('That address is not reachable from here.');
    }
    const result = await fetchOnce(url, maxBytes);
    if (result.buffer) {
      const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(result.contentDisposition ?? '');
      let filename: string | null = null;
      try { filename = named ? decodeURIComponent(named[1]) : decodeURIComponent(path.basename(url.pathname)); } catch { /* unnamed */ }
      return { buffer: result.buffer, filename: filename || null };
    }
    url = new URL(result.redirect!, url);
  }
  throw new Error('The URL redirects too many times.');
}
