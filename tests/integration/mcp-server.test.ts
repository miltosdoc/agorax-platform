/**
 * MCP server (docs/MCP.md) — no database, no network.
 *
 * What is pinned here:
 *   1. who may use MCP (MCP_ACCESS; administrators only by default);
 *   2. the protocol: version negotiation, notifications, batches, errors;
 *   3. the tools: every schema is well-formed, a tool sends the platform
 *      exactly what the caller gave, and a refusal comes back in the
 *      platform's own words;
 *   4. the boundaries: tools cannot vote or manage tokens, the internal
 *      identity is installed after the session, uploads cannot be pointed at
 *      private addresses and an upload link works once.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../server/db', () => ({ db: {}, pool: {} }));
vi.mock('../../server/storage', () => ({ storage: { getUser: vi.fn() } }));

const callApi = vi.fn();
vi.mock('../../server/mcp/internal', () => ({ callApi: (...args: unknown[]) => callApi(...args) }));

import { bearerToken, mayUseMcp, mcpAccessMode } from '../../server/mcp/access';
import { handleMcpBody } from '../../server/mcp/protocol';
import { TOOLS } from '../../server/mcp/tools';
import { consumeUploadTicket, isPrivateAddress, issueUploadTicket, peekUploadTicket } from '../../server/mcp/uploads';

const root = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const ctx = {
  user: { id: 7, username: 'founder', name: 'Founder', isAdmin: true, accountStatus: 'active', requiresConsent: false } as any,
  publicUrl: 'https://agora.example',
  mcpUrl: 'https://agora.example/mcp',
};

/** `id: null` makes it a notification. */
const rpc = (method: string, params?: unknown, id: number | null = 1) =>
  ({ jsonrpc: '2.0', method, ...(id === null ? {} : { id }), ...(params === undefined ? {} : { params }) });

async function callTool(name: string, args: Record<string, unknown>) {
  const { body } = await handleMcpBody(ctx, rpc('tools/call', { name, arguments: args })) as any;
  const result = body.result;
  const text = result.content[0].text as string;
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* plain text */ }
  return { isError: result.isError === true, text, data };
}

beforeEach(() => {
  callApi.mockReset();
});

describe('who may use MCP', () => {
  const original = process.env.MCP_ACCESS;
  afterEach(() => {
    if (original === undefined) delete process.env.MCP_ACCESS; else process.env.MCP_ACCESS = original;
  });

  const admin = { isAdmin: true, accountStatus: 'active' };
  const member = { isAdmin: false, accountStatus: 'active' };

  it('is administrators only unless configured otherwise', () => {
    delete process.env.MCP_ACCESS;
    expect(mcpAccessMode()).toBe('admin');
    expect(mayUseMcp(admin)).toBe(true);
    expect(mayUseMcp(member)).toBe(false);
    expect(mayUseMcp(undefined)).toBe(false);
  });

  it('an unrecognised value falls back to administrators only', () => {
    process.env.MCP_ACCESS = 'everyone';
    expect(mcpAccessMode()).toBe('admin');
    expect(mayUseMcp(member)).toBe(false);
  });

  it('opens to every member with MCP_ACCESS=all, never to a banned account', () => {
    process.env.MCP_ACCESS = 'all';
    expect(mayUseMcp(member)).toBe(true);
    expect(mayUseMcp({ isAdmin: true, accountStatus: 'banned' })).toBe(false);
  });

  it('closes to everyone with MCP_ACCESS=off', () => {
    process.env.MCP_ACCESS = 'off';
    expect(mayUseMcp(admin)).toBe(false);
  });

  it('reads a bearer token and nothing else', () => {
    expect(bearerToken('Bearer agx_abc')).toBe('agx_abc');
    expect(bearerToken('bearer   agx_abc  ')).toBe('agx_abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
  });
});

describe('protocol', () => {
  it('answers initialize with the requested version when it knows it', async () => {
    const { body } = await handleMcpBody(ctx, rpc('initialize', { protocolVersion: '2025-03-26' })) as any;
    expect(body.result.protocolVersion).toBe('2025-03-26');
    expect(body.result.capabilities).toEqual({ tools: {} });
    expect(body.result.serverInfo.name).toBe('agorax');
  });

  it('answers an unknown version with its own latest', async () => {
    const { body } = await handleMcpBody(ctx, rpc('initialize', { protocolVersion: '1999-01-01' })) as any;
    expect(body.result.protocolVersion).toBe('2025-11-25');
  });

  it('has nothing to say to a notification', async () => {
    expect(await handleMcpBody(ctx, rpc('notifications/initialized', undefined, null))).toEqual({});
  });

  it('answers a batch in order and skips its notifications', async () => {
    const { body } = await handleMcpBody(ctx, [
      rpc('ping', undefined, 1),
      rpc('notifications/initialized', undefined, null),
      rpc('nope', undefined, 2),
    ]) as any;
    expect(body).toHaveLength(2);
    expect(body[0]).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    expect(body[1].error.code).toBe(-32601);
  });

  it('rejects what is not JSON-RPC', async () => {
    const { body } = await handleMcpBody(ctx, { hello: 'world', method: 'x' }) as any;
    expect(body.error.code).toBe(-32600);
  });

  it('reports an unknown tool as a tool error, not a protocol error', async () => {
    const result = await callTool('no_such_tool', {});
    expect(result.isError).toBe(true);
  });
});

describe('tools', () => {
  it('lists every tool with a well-formed schema', async () => {
    const { body } = await handleMcpBody(ctx, rpc('tools/list')) as any;
    const tools = body.result.tools as any[];
    expect(tools.length).toBe(TOOLS.length);
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe('object');
      for (const key of tool.inputSchema.required ?? []) {
        expect(Object.keys(tool.inputSchema.properties), `${tool.name}.${key}`).toContain(key);
      }
    }
  });

  it('covers communities, proposals, the forum and the library', () => {
    const names = TOOLS.map((tool) => tool.name);
    for (const name of [
      'create_community', 'update_community',
      'create_proposal', 'submit_proposal', 'add_proposal_option', 'add_amendment',
      'create_forum_topic', 'reply_to_forum_topic',
      'add_library_item', 'create_library_upload_link',
    ]) expect(names).toContain(name);
  });

  it('marks reads as read-only and removals as destructive', () => {
    const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
    expect(byName.get('list_communities')!.readOnly).toBe(true);
    expect(byName.get('create_proposal')!.readOnly).not.toBe(true);
    expect(byName.get('delete_proposal')!.destructive).toBe(true);
    expect(byName.get('delete_library_item')!.destructive).toBe(true);
  });

  it('create_community offers every setting the platform accepts', () => {
    const offered = Object.keys((TOOLS.find((tool) => tool.name === 'create_community')!.inputSchema as any).properties);
    const source = read('shared/community-settings.ts');
    const accepted = /export interface CommunitySettingsInput \{([\s\S]*?)\n\}/.exec(source)![1]
      .split('\n').map((line) => /^\s*(\w+)\?:/.exec(line)?.[1]).filter(Boolean) as string[];
    // Derived from `type` by the platform, never taken from the caller.
    const derived = ['governanceModel'];
    expect(accepted.filter((key) => !derived.includes(key) && !offered.includes(key))).toEqual([]);
  });

  it('create_proposal sends the fields it was given, as the member, and leaves a draft', async () => {
    callApi.mockResolvedValueOnce({ ok: true, status: 201, data: { id: 42, status: 'draft' } });
    const result = await callTool('create_proposal', {
      community_id: 3, kind: 'poll', track: 'deliberation', question: 'Πότε;',
      ballotOptions: ['Δευτέρα', 'Τρίτη'], deliberationDurationHours: 48,
    });
    expect(result.isError).toBe(false);
    expect(callApi).toHaveBeenCalledTimes(1);
    expect(callApi).toHaveBeenCalledWith(7, 'POST', '/api/communities/3/proposals', {
      json: { kind: 'poll', track: 'deliberation', question: 'Πότε;', ballotOptions: ['Δευτέρα', 'Τρίτη'], deliberationDurationHours: 48 },
    });
    expect(result.data.url).toBe('https://agora.example/proposals/42');
    expect(result.data.next).toMatch(/submit_proposal/);
  });

  it('create_proposal with submit opens the draft it just made', async () => {
    callApi
      .mockResolvedValueOnce({ ok: true, status: 201, data: { id: 42, status: 'draft' } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { id: 42, status: 'community_signal' } });
    const result = await callTool('create_proposal', { community_id: 3, question: 'Q', solution: 'S', submit: true });
    expect(callApi.mock.calls[1].slice(0, 3)).toEqual([7, 'POST', '/api/proposals/42/submit']);
    expect(result.data.submitted).toBe(true);
    expect(result.data.status).toBe('community_signal');
  });

  it('keeps the draft and says why when opening it is refused', async () => {
    callApi
      .mockResolvedValueOnce({ ok: true, status: 201, data: { id: 42, status: 'draft' } })
      .mockResolvedValueOnce({ ok: false, status: 409, data: { message: 'Community has reached its concurrent-votes cap (1).' } });
    const result = await callTool('create_proposal', { community_id: 3, question: 'Q', solution: 'S', submit: true });
    expect(result.isError).toBe(false);
    expect(result.data.submitted).toBe(false);
    expect(result.data.submitError).toMatch(/concurrent-votes cap/);
  });

  it('relays the platform\'s refusal word for word', async () => {
    callApi.mockResolvedValueOnce({ ok: false, status: 403, data: { message: 'Must be a community member to submit proposals' } });
    const result = await callTool('create_proposal', { community_id: 3, question: 'Q', solution: 'S' });
    expect(result.isError).toBe(true);
    expect(result.text).toBe('Must be a community member to submit proposals (HTTP 403)');
  });

  it('update_community changes only what was sent', async () => {
    callApi.mockResolvedValueOnce({ ok: true, status: 200, data: { id: 3 } });
    await callTool('update_community', { community_id: 3, description: 'Νέα' });
    expect(callApi).toHaveBeenCalledWith(7, 'PATCH', '/api/communities/3', { json: { description: 'Νέα' } });
  });

  it('refuses a bad id before calling the platform', async () => {
    const result = await callTool('get_proposal', { proposal_id: 'abc' });
    expect(result.isError).toBe(true);
    expect(callApi).not.toHaveBeenCalled();
  });

  it('a reply goes to the forum as a child of its topic', async () => {
    callApi.mockResolvedValueOnce({ ok: true, status: 201, data: { id: 9 } });
    await callTool('reply_to_forum_topic', { community_id: 3, topic_id: 5, content: 'Συμφωνώ' });
    expect(callApi).toHaveBeenCalledWith(7, 'POST', '/api/communities/3/posts', { json: { parentId: 5, content: 'Συμφωνώ' } });
  });

  it('an upload needs exactly one source', async () => {
    const none = await callTool('add_library_item', { community_id: 3, kind: 'document', title: 'T' });
    const two = await callTool('add_library_item', { community_id: 3, kind: 'document', title: 'T', text: 'a', source_url: 'https://x.example/a.pdf' });
    expect(none.isError).toBe(true);
    expect(two.isError).toBe(true);
    expect(callApi).not.toHaveBeenCalled();
  });

  it('text becomes a .txt document in the library', async () => {
    callApi.mockResolvedValueOnce({ ok: true, status: 201, data: { id: 1, filePath: 'c3/document-x.txt' } });
    const result = await callTool('add_library_item', { community_id: 3, kind: 'document', title: 'Πρακτικά', text: 'Κείμενο' });
    const [userId, method, path, options] = callApi.mock.calls[0];
    expect([userId, method, path]).toEqual([7, 'POST', '/api/communities/3/media']);
    expect(options.query).toEqual({ kind: 'document' });
    expect(options.body.toString('utf8')).toBe('Κείμενο');
    expect(decodeURIComponent(options.headers['x-file-name'])).toBe('Πρακτικά.txt');
    expect(decodeURIComponent(options.headers['x-media-title'])).toBe('Πρακτικά');
    expect(result.data.fileUrl).toBe('https://agora.example/media/c3/document-x.txt');
  });

  it('an upload link points at this endpoint and names the curl command', async () => {
    const result = await callTool('create_library_upload_link', { community_id: 3, kind: 'video', title: 'Συνέλευση', filename: 'a.mp4' });
    expect(result.data.upload_url).toMatch(/^https:\/\/agora\.example\/mcp\/upload\/[A-Za-z0-9_-]{43}$/);
    expect(result.data.curl).toContain(result.data.upload_url);
    expect(callApi).not.toHaveBeenCalled();
  });
});

describe('boundaries', () => {
  it('no tool casts a vote', () => {
    const source = read('server/mcp/tools.ts');
    expect(source).not.toMatch(/\/vote`|\/vote'|blind-sign|anonymous-vote|\/ballot/);
  });

  it('the internal identity cannot reach ballots, administration or tokens', () => {
    const source = read('server/mcp/internal.ts');
    const forbidden = /const FORBIDDEN_PATHS: RegExp\[\] = \[([\s\S]*?)\];/.exec(source)![1];
    for (const fragment of ['\\/api\\/mcp\\/', '\\/api\\/admin\\/', 'vote|blind-sign|blind-key|anonymous-vote', 'removal-votes']) {
      expect(forbidden).toContain(fragment);
    }
    // A wrong secret is refused, never downgraded to an anonymous request.
    expect(source).toMatch(/if \(!secretMatches\(provided\) \|\| !isLoopback\(req\.socket\.remoteAddress\)\) \{\s*return res\.status\(403\)/);
  });

  it('the internal identity is installed after the session, so it decides req.user', () => {
    const auth = read('server/auth.ts');
    expect(auth.indexOf('app.use(mcpInternalAuth)')).toBeGreaterThan(auth.indexOf('app.use(passport.session())'));
  });

  it('tokens are managed from a session only, by an account that may use MCP', () => {
    const router = read('server/routers/mcp.ts');
    expect(router).toMatch(/if \(req\.viaMcp\) return res\.status\(403\)/);
    for (const route of ["app.get('/api/mcp/tokens'", "app.post('/api/mcp/tokens'", "app.delete('/api/mcp/tokens/:id'"]) {
      const line = router.split('\n').find((l) => l.includes(route))!;
      expect(line).toContain('requireAuth, requireMcpAccess');
    }
  });

  it('only the hash of a token is stored', () => {
    const access = read('server/mcp/access.ts');
    expect(access).toMatch(/tokenHash: hashToken\(token\)/);
    expect(read('migrations/0067_mcp_tokens.sql')).toMatch(/token_hash text NOT NULL UNIQUE/);
    expect(read('shared/schema.ts')).toMatch(/export const mcpTokens = pgTable\("mcp_tokens"/);
  });

  it('a URL upload cannot be pointed at a private address', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.110', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip']) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '193.92.150.3', '2a00:1450:4001:81b::200e']) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('an upload link works once', () => {
    const { ticket } = issueUploadTicket({ userId: 7, target: { type: 'community', id: 3 }, kind: 'video', title: 'T', filename: 'a.mp4' });
    expect(peekUploadTicket(ticket)?.userId).toBe(7);
    expect(consumeUploadTicket(ticket)?.filename).toBe('a.mp4');
    expect(consumeUploadTicket(ticket)).toBeNull();
    expect(peekUploadTicket('nope')).toBeNull();
  });
});
