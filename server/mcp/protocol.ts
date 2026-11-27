/**
 * The Model Context Protocol, as much of it as serving tools takes.
 *
 * Streamable HTTP transport, stateless: every POST carries one JSON-RPC
 * message (or a batch) and gets its answer as plain JSON. There are no
 * server-initiated messages, so there is no SSE stream and no session to
 * keep — which is also what lets any instance answer any request.
 */
import { logger } from '../utils/logger';
import { TOOLS, TOOLS_BY_NAME, ToolError, type ToolContext } from './tools';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];

const INSTRUCTIONS = [
  'AgoraX (Αγορά) is a deliberative-democracy platform. This connection acts as one member — call whoami to see which —',
  'and everything it creates is authored by them and visible to the communities concerned.',
  '',
  'Vocabulary: a community (κοινότητα) holds proposals (θέματα), a forum (νήμα) and a library (βιβλιοθήκη); a thematic group (ομάδα) is a topic room inside a community, where members discuss and endorse proposals for the whole community.',
  'A proposal is one of four kinds — decision, statute (καταστατικό), election, poll (δημοσκόπηση) — and reaches the',
  'ballot either through deliberation (διαβούλευση: amendments, or collected answers/candidates) or directly.',
  '',
  'create_proposal makes a private draft unless `submit` is true; opening a proposal notifies the community\'s members,',
  'so confirm the text with the member first. Refusals carry the platform\'s own reason — relay it rather than retrying.',
  'Voting is not available here: a ballot is cast by the member, in the app.',
].join('\n');

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

const rpcError = (id: JsonRpcRequest['id'], code: number, message: string) =>
  ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

const rpcResult = (id: JsonRpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null, null, 1);
}

async function callTool(ctx: ToolContext, params: any) {
  const tool = TOOLS_BY_NAME.get(params?.name);
  if (!tool) return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${params?.name}` }] };
  const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  try {
    const result = await tool.handler(ctx, args);
    return { content: [{ type: 'text', text: asText(result) }] };
  } catch (err: any) {
    if (err instanceof ToolError) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
    logger.error('[mcp] tool failed', { tool: tool.name, err: err?.stack ?? String(err) });
    return { isError: true, content: [{ type: 'text', text: 'The platform could not complete this request.' }] };
  }
}

/** Answer one message. Returns undefined for a notification (no reply due). */
async function handleOne(ctx: ToolContext, message: JsonRpcRequest): Promise<unknown | undefined> {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    // A response to something we never asked is simply dropped.
    if (message && typeof message === 'object' && !('method' in message)) return undefined;
    return rpcError((message as any)?.id, -32600, 'Invalid request');
  }
  const isNotification = message.id === undefined;
  if (isNotification) return undefined;

  switch (message.method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      return rpcResult(message.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'agorax', title: 'AgoraX', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(message.id, {});
    case 'tools/list':
      return rpcResult(message.id, {
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: {
            title: tool.title,
            readOnlyHint: tool.readOnly === true,
            destructiveHint: tool.destructive === true,
            openWorldHint: false,
          },
        })),
      });
    case 'tools/call':
      return rpcResult(message.id, await callTool(ctx, message.params));
    case 'resources/list':
      return rpcResult(message.id, { resources: [] });
    case 'prompts/list':
      return rpcResult(message.id, { prompts: [] });
    default:
      return rpcError(message.id, -32601, `Method not found: ${message.method}`);
  }
}

/**
 * Answer a POST body. `body` undefined in the result means "202, nothing to
 * say" — the body held only notifications.
 */
export async function handleMcpBody(ctx: ToolContext, body: unknown): Promise<{ body?: unknown }> {
  if (Array.isArray(body)) {
    if (body.length === 0) return { body: rpcError(null, -32600, 'Invalid request') };
    const replies: unknown[] = [];
    // In order: a batch may create something and then use it.
    for (const message of body) {
      const reply = await handleOne(ctx, message);
      if (reply !== undefined) replies.push(reply);
    }
    return replies.length ? { body: replies } : {};
  }
  const reply = await handleOne(ctx, body as JsonRpcRequest);
  return reply === undefined ? {} : { body: reply };
}
