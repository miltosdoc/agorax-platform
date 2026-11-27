/**
 * The MCP tools: what an assistant can do on a member's behalf.
 *
 * Each tool is a thin, typed front for requests to the platform's own API,
 * made as the member (see ./internal.ts). Nothing here decides who may do
 * what — the route handlers do, and their refusals come back to the
 * assistant word for word.
 *
 * Deliberately absent: casting a vote. A ballot is the member's own act.
 */
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { communityMembers, type User } from '@shared/schema';
import {
  COMMUNITY_JOIN_POLICIES, COMMUNITY_PROPOSAL_POLICIES, COMMUNITY_SORTITION_MODES,
  COMMUNITY_SYNTHESIS_MODES, COMMUNITY_TYPES, COMMUNITY_VISIBILITY_LEVELS, CONSTITUTION_SCOPES,
  COMMUNITY_GROUP_CREATION_POLICIES, COMMUNITY_PACES,
} from '@shared/community-settings';
import { MAJORITY_RULES, PROPOSAL_KINDS, kindCollectsOptions, proposalKindOf } from '@shared/proposal-kinds';
import { articleSectionsFor } from '@shared/statute-articles';
import { THUMBNAIL_MOTIFS, THUMBNAIL_PALETTE_KEYS } from '@shared/thumbnails';
import { isKind, type Kind } from '../utils/media-rules';
import { callApi, type ApiCallOptions, type ApiResult } from './internal';
import { fetchPublicUrl, issueUploadTicket, maxBytesFor, storeUpload, type UploadTarget } from './uploads';

export interface ToolContext {
  user: User;
  /** Where the web app is reached, for links in results. No trailing slash. */
  publicUrl: string;
  /** Where this MCP endpoint was reached, for upload links. No trailing slash. */
  mcpUrl: string;
}

/** A refusal the assistant should read and act on, not a server fault. */
export class ToolError extends Error {}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** True when the tool only reads. */
  readOnly?: boolean;
  /** True when the tool removes something. */
  destructive?: boolean;
  handler: (ctx: ToolContext, args: Record<string, any>) => Promise<unknown>;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function unwrap(result: ApiResult): any {
  if (result.ok) return result.data;
  const message = typeof result.data === 'object' && result.data?.message
    ? result.data.message
    : typeof result.data === 'string' && result.data.length < 300 ? result.data : 'Request failed';
  const extra = typeof result.data === 'object' && result.data
    ? Object.fromEntries(Object.entries(result.data).filter(([key]) => key !== 'message'))
    : {};
  const detail = Object.keys(extra).length ? ` ${JSON.stringify(extra)}` : '';
  throw new ToolError(`${message} (HTTP ${result.status})${detail}`);
}

async function api(ctx: ToolContext, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, options?: ApiCallOptions) {
  return unwrap(await callApi(ctx.user.id, method, path, options));
}

function id(args: Record<string, any>, key: string): number {
  const value = Number(args[key]);
  if (!Number.isInteger(value) || value <= 0) throw new ToolError(`${key} must be a positive integer`);
  return value;
}

function text(args: Record<string, any>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') throw new ToolError(`${key} is required`);
  return value;
}

/** Only the keys the caller actually sent, so a PATCH changes nothing else. */
function pick(args: Record<string, any>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (args[key] !== undefined && args[key] !== null) out[key] = args[key];
  return out;
}

const communityUrl = (ctx: ToolContext, communityId: number) => `${ctx.publicUrl}/communities/${communityId}`;
const proposalUrl = (ctx: ToolContext, proposalId: number) => `${ctx.publicUrl}/proposals/${proposalId}`;
const topicUrl = (ctx: ToolContext, communityId: number, topicId: number) =>
  `${ctx.publicUrl}/communities/${communityId}?tab=forum&post=${topicId}`;

const integer = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'integer', description, ...extra });
const string = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const boolean = (description: string) => ({ type: 'boolean', description });
const oneOf = (values: readonly string[], description: string) => ({ type: 'string', enum: [...values], description });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});

const COMMUNITY_ID = integer('The community (κοινότητα) id.');
const PROPOSAL_ID = integer('The proposal (θέμα / πρόταση) id.');

// ─── Community settings ─────────────────────────────────────────────────────

const hours = (what: string, min = 1) => integer(`${what}, in hours (${min}–8760).`, { minimum: min, maximum: 8760 });
const percent = (what: string) => ({ type: 'number', minimum: 0, maximum: 100, description: `${what}, as a percentage 0–100. 0 = no quorum.` });

/** Every setting a community has. The same list serves create and update. */
const COMMUNITY_SETTINGS: Record<string, unknown> = {
  name: string('The community\'s name.'),
  description: string('What the community is for.'),
  type: oneOf(COMMUNITY_TYPES,
    'autonomous (αυτόνομη): no administrators — members change the settings by vote. '
    + 'managed (διαχειριζόμενη): a founder and administrators set them. Default autonomous.'),
  joinPolicy: oneOf(COMMUNITY_JOIN_POLICIES, 'Who may join: open (anyone), approval (admins approve requests), invite_only. Default open.'),
  contentVisibility: oneOf(COMMUNITY_VISIBILITY_LEVELS, 'Who reads proposals, forum and library: public or members. Default public.'),
  memberListVisibility: oneOf(COMMUNITY_VISIBILITY_LEVELS, 'Who sees the member list: public or members. Default public.'),
  proposalPolicy: oneOf(COMMUNITY_PROPOSAL_POLICIES, 'Who may submit proposals (managed communities only): all_members, admins, founder. Default all_members.'),
  requireGovgrVerification: boolean('Require gov.gr identity verification of members. Default false.'),
  maxConcurrentVotes: integer('How many votes may be open at once; -1 = unlimited (default).'),
  minParticipationPct: percent('Quorum for a decision to be binding'),
  decisionMajority: oneOf(MAJORITY_RULES, 'Majority a decision needs. Default simple.'),

  // Deliberation (συνδιαμόρφωση)
  deliberationMinHours: hours('Shortest deliberation phase an author may choose (default 24)'),
  deliberationMaxHours: hours('Longest deliberation phase an author may choose (default 336)'),
  communitySignalHours: hours('Default length of the deliberation phase; 0 = no deadline (default 48)', 0),
  authorReviewHours: hours('Time the author has to review amendments; 0 = no deadline (default 72)', 0),
  finalReviewHours: hours('Time the author has to accept the merged final text; 0 = no deadline (default 24)', 0),
  maxAmendmentsPerProposal: integer('Amendments allowed per proposal; -1 = unlimited (default).'),
  amendmentThreshold: { type: 'number', minimum: 0, maximum: 1, description: 'Net member support (0–1) that flags a rejected amendment for the jury. Default 0.5.' },
  amendmentInclusionThreshold: { type: 'number', minimum: 0, maximum: 1, description: 'Member support (0–1) an amendment needs to enter the final text. Default 0.6.' },
  synthesisMode: oneOf(COMMUNITY_SYNTHESIS_MODES, 'Who writes the final text after deliberation: ai (default) or sortition (a drawn jury, with AI as fallback).'),
  sortitionSize: integer('Jury size (3–500), a head count or a percentage per sortitionMode. Default 12.', { minimum: 3, maximum: 500 }),
  sortitionMode: oneOf(COMMUNITY_SORTITION_MODES, 'Whether sortitionSize is absolute (default) or a percentage of members.'),
  sortitionResponseHours: integer('Hours a drawn juror has to respond (1–720). Default 72.', { minimum: 1, maximum: 720 }),

  // Voting, and the terms for each kind of vote
  votingHours: hours('Default voting period; 0 = no deadline (default 168)', 0),
  votingMinHours: hours('Shortest voting period for a decision (default 24)'),
  votingMaxHours: hours('Longest voting period for a decision (default 720)'),
  statuteEnabled: boolean('Whether the community holds statute (καταστατικό) votes. Default true.'),
  statuteMinHours: hours('Shortest voting period for a statute (default 72)'),
  statuteMaxHours: hours('Longest voting period for a statute (default 720)'),
  statuteMajority: oneOf(MAJORITY_RULES, 'Majority a statute needs. Default two_thirds.'),
  statuteMinParticipationPct: percent('Quorum for a statute vote'),
  electionEnabled: boolean('Whether the community holds elections. Default true.'),
  electionMinHours: hours('Shortest voting period for an election (default 48)'),
  electionMaxHours: hours('Longest voting period for an election (default 336)'),
  electionMinParticipationPct: percent('Quorum for an election'),
  electionNominationsEnabled: boolean('Whether an election may open with a nominations phase. Default true.'),
  pollEnabled: boolean('Whether the community holds polls (δημοσκοπήσεις). Default true.'),
  pollSuggestionsEnabled: boolean('Whether a poll may open with a phase where members suggest answers. Default true.'),
  pollMinHours: hours('Shortest voting period for a poll (default 24)'),
  pollMaxHours: hours('Longest voting period for a poll (default 336)'),
  constitutionScope: oneOf(CONSTITUTION_SCOPES, 'What the community\'s constitution page gathers from its decided votes. Default all.'),
  groupsEnabled: boolean('Whether members may form thematic groups (ομάδες) inside the community. A group discusses one topic and '
    + 'sends a proposal to the whole community once 50%+1 of its members endorse it; the community still votes. Default false.'),
  groupCreationPolicy: oneOf(COMMUNITY_GROUP_CREATION_POLICIES, 'Who may create a thematic group: all_members (default) or admins (managed communities only).'),
};
const COMMUNITY_SETTING_KEYS = Object.keys(COMMUNITY_SETTINGS);

// ─── Uploads ────────────────────────────────────────────────────────────────

const MEDIA_KIND = oneOf(['document', 'video', 'podcast'],
  'document: .pdf .doc .docx .odt .txt, up to 25 MB (a library also takes .apkg). '
  + 'video: .mp4 .mov, up to 120 MB. podcast (audio): .mp3 .m4a, up to 120 MB.');

const UPLOAD_SOURCE = {
  source_url: string('A public https:// URL the server downloads the file from. Use for anything large that is already online.'),
  text: string('The file\'s content as plain text; stored as a .txt document. Use for notes or text you wrote.'),
  content_base64: string('The file\'s bytes, base64-encoded. Only for small files (a few MB at most).'),
  filename: string('File name with its extension, e.g. "statute.pdf". Required with content_base64; otherwise taken from the URL or the title.'),
};

function mediaKind(args: Record<string, any>): Kind {
  if (!isKind(args.kind)) throw new ToolError("kind must be 'document', 'video' or 'podcast'");
  return args.kind;
}

function safeFilename(name: string): string {
  return name.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200);
}

async function uploadFromArgs(ctx: ToolContext, target: UploadTarget, args: Record<string, any>) {
  const kind = mediaKind(args);
  const title = text(args, 'title').trim().slice(0, 200);
  const sources = ['source_url', 'text', 'content_base64'].filter((key) => typeof args[key] === 'string' && args[key] !== '');
  if (sources.length !== 1) {
    throw new ToolError('Give exactly one of source_url, text or content_base64. For a file on the member\'s own machine, use the upload-link tool instead.');
  }
  let buffer: Buffer;
  let filename: string | null = typeof args.filename === 'string' && args.filename.trim() ? args.filename.trim() : null;
  if (sources[0] === 'text') {
    if (kind !== 'document') throw new ToolError('text can only be stored as a document');
    buffer = Buffer.from(args.text, 'utf8');
    filename = (filename ?? title).replace(/\.[A-Za-z0-9]{1,5}$/, '') + '.txt';
  } else if (sources[0] === 'content_base64') {
    if (!filename) throw new ToolError('filename (with its extension) is required with content_base64');
    buffer = Buffer.from(args.content_base64, 'base64');
    if (buffer.length === 0) throw new ToolError('content_base64 is empty or not valid base64');
  } else {
    let fetched;
    try {
      fetched = await fetchPublicUrl(args.source_url, maxBytesFor(kind));
    } catch (err: any) {
      throw new ToolError(`Could not fetch source_url: ${err?.message ?? err}`);
    }
    buffer = fetched.buffer;
    filename = filename ?? fetched.filename;
    if (!filename) throw new ToolError('The URL does not name a file; pass filename with its extension');
  }
  return unwrap(await storeUpload({ userId: ctx.user.id, target, kind, title, filename: safeFilename(filename) }, buffer));
}

function uploadLink(ctx: ToolContext, target: UploadTarget, args: Record<string, any>) {
  const kind = mediaKind(args);
  const title = text(args, 'title').trim().slice(0, 200);
  const filename = safeFilename(text(args, 'filename').trim());
  let issued;
  try {
    issued = issueUploadTicket({ userId: ctx.user.id, target, kind, title, filename });
  } catch (err: any) {
    throw new ToolError(err?.message ?? 'Could not make an upload link');
  }
  const uploadUrl = `${ctx.mcpUrl}/upload/${issued.ticket}`;
  return {
    upload_url: uploadUrl,
    method: 'PUT',
    expires_at: issued.expiresAt.toISOString(),
    max_megabytes: Math.round(maxBytesFor(kind) / 1024 / 1024),
    curl: `curl -fsS -T '<path to ${filename}>' '${uploadUrl}'`,
    note: 'Single use. Send the raw file as the request body. The response is the stored item.',
  };
}

// ─── Tools ──────────────────────────────────────────────────────────────────

export const TOOLS: ToolDefinition[] = [
  {
    name: 'whoami',
    title: 'Who am I',
    description: 'The account this connection acts as. Everything other tools create is authored by this member.',
    readOnly: true,
    inputSchema: object({}),
    handler: async (ctx) => ({
      id: ctx.user.id,
      username: ctx.user.username,
      name: ctx.user.name,
      isAdmin: ctx.user.isAdmin,
      requiresConsent: ctx.user.requiresConsent === true,
      site: ctx.publicUrl,
    }),
  },

  // ── Communities ──────────────────────────────────────────────────────────
  {
    name: 'list_communities',
    title: 'List communities',
    description: 'Communities (ομάδες / κοινότητες) on the platform, with member counts and each one\'s latest proposal. '
      + 'By default only those the member belongs to.',
    readOnly: true,
    inputSchema: object({
      scope: oneOf(['mine', 'all'], 'mine (default): communities the member belongs to. all: every community the member can see.'),
      query: string('Keep only communities whose name or description contains this text.'),
    }),
    handler: async (ctx, args) => {
      let list: any[] = await api(ctx, 'GET', '/api/communities');
      const memberships = await db.select({ communityId: communityMembers.communityId, role: communityMembers.role })
        .from(communityMembers).where(eq(communityMembers.userId, ctx.user.id));
      const roles = new Map(memberships.map((m) => [m.communityId, m.role]));
      if (args.scope !== 'all') list = list.filter((c) => roles.has(c.id));
      if (typeof args.query === 'string' && args.query.trim()) {
        const needle = args.query.trim().toLocaleLowerCase('el');
        list = list.filter((c) => `${c.name} ${c.description ?? ''}`.toLocaleLowerCase('el').includes(needle));
      }
      return list.map((c) => ({
        id: c.id,
        name: c.name,
        description: c.description ?? null,
        type: c.type,
        joinPolicy: c.joinPolicy,
        contentVisibility: c.contentVisibility,
        memberCount: c.memberCount,
        myRole: roles.get(c.id) ?? null,
        latestProposal: c.latestProposal ?? null,
        url: communityUrl(ctx, c.id),
      }));
    },
  },
  {
    name: 'get_community',
    title: 'Get a community',
    description: 'One community with all of its settings, the member\'s role in it and its proposals at a glance.',
    readOnly: true,
    inputSchema: object({ community_id: COMMUNITY_ID }, ['community_id']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      const [community, summary] = await Promise.all([
        api(ctx, 'GET', `/api/communities/${communityId}`),
        api(ctx, 'GET', `/api/communities/${communityId}/summary`),
      ]);
      return { settings: community, summary, url: communityUrl(ctx, communityId) };
    },
  },
  {
    name: 'create_community',
    title: 'Create a community',
    description: 'Create a community (κοινότητα). The member becomes its founder. Only `name` is required; every other '
      + 'setting has the default named in its description. In an autonomous community the governance settings can later be '
      + 'changed only by member vote, so set them here; in a managed one the founder and admins can edit them at any time.',
    inputSchema: object({
      ...COMMUNITY_SETTINGS,
      pace: oneOf(COMMUNITY_PACES, 'Shortcut used by the app\'s creation walkthrough: fast | balanced (the defaults) | careful. Fills the '
        + 'phase durations, voting ranges, majorities and quorums you leave out; any of those you pass explicitly wins.'),
    }, ['name']),
    handler: async (ctx, args) => {
      const community = await api(ctx, 'POST', '/api/communities', { json: pick(args, [...COMMUNITY_SETTING_KEYS, 'pace']) });
      return { ...community, url: communityUrl(ctx, community.id) };
    },
  },
  {
    name: 'update_community',
    title: 'Update a community',
    description: 'Change a community\'s settings. Send only what should change. Needs the founder or admin role. In an autonomous '
      + 'community only name, description and type can be edited this way — the rest is decided by member vote.',
    inputSchema: object({ community_id: COMMUNITY_ID, ...COMMUNITY_SETTINGS }, ['community_id']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      const changes = pick(args, COMMUNITY_SETTING_KEYS);
      if (Object.keys(changes).length === 0) throw new ToolError('Nothing to change');
      const community = await api(ctx, 'PATCH', `/api/communities/${communityId}`, { json: changes });
      return { ...community, url: communityUrl(ctx, communityId) };
    },
  },
  {
    name: 'list_community_members',
    title: 'List community members',
    description: 'The members of a community and their roles.',
    readOnly: true,
    inputSchema: object({ community_id: COMMUNITY_ID }, ['community_id']),
    handler: async (ctx, args) => api(ctx, 'GET', `/api/communities/${id(args, 'community_id')}/members`),
  },
  {
    name: 'join_community',
    title: 'Join a community',
    description: 'Join a community as the member. In a community that approves requests this files a join request instead.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      message: string('A note to the admins, when the community approves requests (up to 500 characters).'),
    }, ['community_id']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/members`, { json: pick(args, ['message']) }),
  },
  {
    name: 'list_groups',
    title: 'List thematic groups',
    description: 'The thematic groups (ομάδες) of a community: rooms where members discuss one topic. A group discusses; the '
      + 'community votes. A group topic goes to the community as a proposal once 50%+1 of the group members endorse it '
      + '(the endorsement vote is cast by members in the app). Shows whether groups are on and whether the member may create one.',
    readOnly: true,
    inputSchema: object({ community_id: COMMUNITY_ID }, ['community_id']),
    handler: async (ctx, args) => api(ctx, 'GET', `/api/communities/${id(args, 'community_id')}/groups`),
  },
  {
    name: 'create_group',
    title: 'Create a thematic group',
    description: 'Create a thematic group (ομάδα) in a community that has groups turned on. The member becomes its coordinator. '
      + 'Confirm the name with the member first: the group is visible to everyone who can read the community.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      name: string('The group name, up to 60 characters.', { maxLength: 60 }),
      description: string('What the group discusses, up to 500 characters.', { maxLength: 500 }),
      emoji: string('One emoji shown beside the name.'),
    }, ['community_id', 'name']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/groups`, { json: pick(args, ['name', 'description', 'emoji']) }),
  },
  {
    name: 'join_group',
    title: 'Join a thematic group',
    description: 'Join a thematic group of a community the member belongs to. Posting, replying and taking stances in a group '
      + 'need membership of it.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      group_id: integer('The group id, from list_groups.'),
    }, ['community_id', 'group_id']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/groups/${id(args, 'group_id')}/join`),
  },
  {
    name: 'create_community_invite',
    title: 'Invite to a community',
    description: 'Make an invitation to a community: a link anyone holding it can use, or — with `username` — an invitation '
      + 'for one named member. Needs the founder or admin role.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      username: string('Invite this member by username. Leave out for a shareable link.'),
      role: oneOf(['member', 'admin'], 'The role the invitation grants. Default member.'),
      maxUses: integer('How many people may use a link invitation.'),
      expiresInDays: integer('Days until the invitation expires.'),
      message: string('A note shown with the invitation.'),
    }, ['community_id']),
    handler: async (ctx, args) => {
      const invite = await api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/invites`, {
        json: pick(args, ['username', 'role', 'maxUses', 'expiresInDays', 'message']),
      });
      return invite?.token ? { ...invite, url: `${ctx.publicUrl}/invite/${invite.token}` } : invite;
    },
  },
  {
    name: 'get_community_constitution',
    title: 'Get a community\'s constitution',
    description: 'The community\'s constitution (καταστατικό) as Markdown: the rules the platform enforces for it and what its '
      + 'decided votes have added — statute articles, decisions, elections.',
    readOnly: true,
    inputSchema: object({ community_id: COMMUNITY_ID }, ['community_id']),
    handler: async (ctx, args) => api(ctx, 'GET', `/api/communities/${id(args, 'community_id')}/constitution.md`),
  },

  // ── Proposals: decisions, statute questions, elections, polls ────────────
  {
    name: 'list_proposals',
    title: 'List proposals',
    description: 'The proposals (θέματα) of a community — decisions, statute questions, elections and polls — including the '
      + 'member\'s own drafts.',
    readOnly: true,
    inputSchema: object({
      community_id: COMMUNITY_ID,
      status: oneOf(['draft', 'review', 'author_review', 'community_signal', 'sortition_synthesis', 'final_review', 'voting', 'decided', 'archived'],
        'Keep only proposals in this state. community_signal is the open deliberation phase.'),
      kind: oneOf(PROPOSAL_KINDS, 'Keep only this kind.'),
    }, ['community_id']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      let list: any[] = await api(ctx, 'GET', `/api/communities/${communityId}/proposals`, { query: { status: args.status } });
      if (args.kind) list = list.filter((p) => proposalKindOf(p.kind) === args.kind);
      return list.map((p) => ({
        id: p.id,
        kind: proposalKindOf(p.kind),
        track: p.track,
        status: p.status,
        question: p.question,
        category: p.category ?? null,
        author: p.authorName ?? p.authorUsername ?? null,
        phaseDeadline: p.phaseDeadline ?? null,
        createdAt: p.createdAt,
        url: proposalUrl(ctx, p.id),
      }));
    },
  },
  {
    name: 'get_proposal',
    title: 'Get a proposal',
    description: 'One proposal in full: its text and settings, its current phase, and what deliberation has gathered so far — '
      + 'amendments for a decision or statute, collected options for an election or poll — plus the result once there is one.',
    readOnly: true,
    inputSchema: object({ proposal_id: PROPOSAL_ID }, ['proposal_id']),
    handler: async (ctx, args) => {
      const proposalId = id(args, 'proposal_id');
      const proposal = await api(ctx, 'GET', `/api/proposals/${proposalId}`);
      const out: Record<string, unknown> = { proposal, url: proposalUrl(ctx, proposalId) };
      const optional = async (key: string, path: string) => {
        const result = await callApi(ctx.user.id, 'GET', path);
        if (result.ok) out[key] = result.data;
      };
      const kind = proposalKindOf(proposal.kind);
      if (kindCollectsOptions(kind)) {
        if (proposal.track !== 'vote') await optional('collectedOptions', `/api/proposals/${proposalId}/options`);
      } else {
        // The refs an amendment to this statute may name.
        const sections = articleSectionsFor(kind, proposal.solution ?? '');
        if (sections) out.articles = sections.map((section) => ({ ref: section.ref, heading: section.heading }));
        await optional('amendments', `/api/proposals/${proposalId}/amendments`);
      }
      if (proposal.status === 'voting' || proposal.status === 'decided') {
        await optional('voteResults', `/api/proposals/${proposalId}/vote-results`);
      }
      return out;
    },
  },
  {
    name: 'create_proposal',
    title: 'Create a proposal',
    description: [
      'Put a question to a community: a decision, a statute question (καταστατικό), an election or a poll (δημοσκόπηση).',
      '',
      'kind — what is voted on:',
      '• decision: a proposal the community adopts or rejects. Needs `solution` (the text).',
      '• statute: text for the community\'s statute. Needs `solution`. When the text is laid out in articles (a line such as '
        + '"Άρθρο 1 — Τίτλος" before each one) members amend and vote on it article by article; `structure_statute_text` '
        + 'lays a plain text out that way.',
      '• election: a choice between candidates. `solution` is an optional description of the role.',
      '• poll: a sounding of opinion; decides nothing. `solution` is an optional description.',
      '',
      'track — how it reaches the ballot:',
      '• deliberation (διαβούλευση / συνδιαμόρφωση, the default): for a decision or statute, members propose amendments and '
        + 'the author accepts or rejects them before the vote; for an election or poll, members add candidates or answers. '
        + '`ballotOptions` then only seeds that list. `deliberationDurationHours` sets the phase length.',
      '• vote: straight to the ballot. `votingDurationHours` is required. `ballotOptions` (2–10) makes it multiple choice; '
        + 'without them it is Yes / No / Abstain. An election needs at least two.',
      '',
      'Durations must fall inside the community\'s range for the kind (see get_community); a refusal names the range.',
      '',
      'The proposal is created as a draft only its author sees. Pass `submit: true` to open it at once — members are then '
        + 'notified — or review it and call submit_proposal. Needs membership of the community.',
    ].join('\n'),
    inputSchema: object({
      community_id: COMMUNITY_ID,
      kind: oneOf(PROPOSAL_KINDS, 'What is voted on. Default decision.'),
      track: oneOf(['deliberation', 'vote'], 'deliberation (default) or vote.'),
      question: string('The title or question, up to 2,000 characters.'),
      solution: string('The text: what is proposed, or the statute text (up to 100,000 characters for a statute, 12,000 otherwise). '
        + 'Required for a decision or statute; an optional description for an election or poll.'),
      category: oneOf(['education', 'healthcare', 'infrastructure', 'environment', 'economy', 'governance', 'other'], 'The subject area.'),
      ballotOptions: { type: 'array', items: { type: 'string', maxLength: 200 }, description: 'Answers or candidates, each up to 200 characters and distinct. A refusal option («Καμία αλλαγή», «Λευκό», «Καμία από τις παραπάνω») is added automatically.' },
      votingDurationHours: integer('How long the vote stays open, in hours. Required on the vote track.'),
      deliberationDurationHours: integer('How long deliberation stays open, in hours. Deliberation track only; the community default applies when left out.'),
      thumbnailKey: string(`The card picture, as "<motif>-<palette>". Motifs: ${THUMBNAIL_MOTIFS.join(', ')}. Palettes: ${THUMBNAIL_PALETTE_KEYS.join(', ')}. Chosen automatically when left out.`),
      submit: boolean('Open the proposal to the community right away instead of leaving a draft. Default false.'),
    }, ['community_id', 'question']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      const proposal = await api(ctx, 'POST', `/api/communities/${communityId}/proposals`, {
        json: pick(args, ['kind', 'track', 'question', 'solution', 'category', 'ballotOptions', 'votingDurationHours', 'deliberationDurationHours', 'thumbnailKey']),
      });
      const url = proposalUrl(ctx, proposal.id);
      if (args.submit !== true) return { ...proposal, url, next: 'This is a draft. Call submit_proposal to open it to the community.' };
      const submitted = await callApi(ctx.user.id, 'POST', `/api/proposals/${proposal.id}/submit`, { json: {} });
      if (!submitted.ok) {
        return { ...proposal, url, submitted: false, submitError: submitted.data?.message ?? `HTTP ${submitted.status}`, next: 'The draft was saved but could not be opened. Fix the cause and call submit_proposal.' };
      }
      return { ...submitted.data, url, submitted: true };
    },
  },
  {
    name: 'update_proposal',
    title: 'Edit a draft proposal',
    description: 'Change the question, text or category of a proposal that is still a draft. Once submitted, the text changes '
      + 'only through amendments. Kind, track, durations and options are fixed at creation — delete the draft and create it '
      + 'again to change those.',
    inputSchema: object({
      proposal_id: PROPOSAL_ID,
      question: string('The new title or question.'),
      solution: string('The new text.'),
      category: string('The new category.'),
    }, ['proposal_id']),
    handler: async (ctx, args) => {
      const proposalId = id(args, 'proposal_id');
      const proposal = await api(ctx, 'PATCH', `/api/proposals/${proposalId}`, { json: pick(args, ['question', 'solution', 'category']) });
      return { ...proposal, url: proposalUrl(ctx, proposalId) };
    },
  },
  {
    name: 'submit_proposal',
    title: 'Open a draft proposal',
    description: 'Open a draft to the community; members are notified. On the deliberation track a decision or statute is first '
      + 'read by the AI check (`validation` in the result) and then enters deliberation, and an election or poll starts '
      + 'collecting candidates or answers. On the vote track the ballot opens immediately.',
    inputSchema: object({ proposal_id: PROPOSAL_ID }, ['proposal_id']),
    handler: async (ctx, args) => {
      const proposalId = id(args, 'proposal_id');
      const proposal = await api(ctx, 'POST', `/api/proposals/${proposalId}/submit`, { json: {} });
      return { ...proposal, url: proposalUrl(ctx, proposalId) };
    },
  },
  {
    name: 'advance_proposal',
    title: 'Move a proposal to its next phase',
    description: 'Move a proposal on before its deadline — typically from deliberation (community_signal) to voting. Needs to be '
      + 'the author, or founder or admin of the community. Refused while amendments still await the author\'s decision; a '
      + 'refused transition lists the valid ones.',
    inputSchema: object({
      proposal_id: PROPOSAL_ID,
      new_state: oneOf(['voting', 'archived', 'community_signal', 'author_review', 'final_review', 'sortition_synthesis', 'decided'],
        'The phase to move to. voting closes deliberation and opens the ballot.'),
    }, ['proposal_id', 'new_state']),
    handler: async (ctx, args) => {
      const proposalId = id(args, 'proposal_id');
      const proposal = await api(ctx, 'POST', `/api/proposals/${proposalId}/transition`, { json: { newState: text(args, 'new_state') } });
      return { ...proposal, url: proposalUrl(ctx, proposalId) };
    },
  },
  {
    name: 'withdraw_proposal',
    title: 'Withdraw a proposal',
    description: 'Archive a proposal that is not going anywhere. It leaves the active lists; the record and everyone\'s '
      + 'contributions stay. Not possible once voting has begun.',
    destructive: true,
    inputSchema: object({ proposal_id: PROPOSAL_ID }, ['proposal_id']),
    handler: async (ctx, args) => api(ctx, 'POST', `/api/proposals/${id(args, 'proposal_id')}/withdraw`, { json: {} }),
  },
  {
    name: 'delete_proposal',
    title: 'Delete a proposal',
    description: 'Delete a proposal for good. Meant for drafts and proposals nobody has engaged with; one with votes is never '
      + 'deleted, and one with amendments or discussion should be withdrawn instead.',
    destructive: true,
    inputSchema: object({ proposal_id: PROPOSAL_ID }, ['proposal_id']),
    handler: async (ctx, args) => {
      await api(ctx, 'DELETE', `/api/proposals/${id(args, 'proposal_id')}`);
      return { deleted: true };
    },
  },
  {
    name: 'structure_statute_text',
    title: 'Lay a statute out in articles',
    description: 'Have the platform\'s AI lay a statute text out in chapters and articles without changing its wording, so that '
      + 'it can be amended and voted on article by article. Returns the text to pass as `solution` to create_proposal with '
      + 'kind statute. Check the result before using it.',
    readOnly: true,
    inputSchema: object({ text: string('The statute text, 30–100,000 characters.') }, ['text']),
    handler: async (ctx, args) => api(ctx, 'POST', '/api/proposals/statute-structure', { json: { text: text(args, 'text') } }),
  },

  // ── Deliberation ─────────────────────────────────────────────────────────
  {
    name: 'add_proposal_option',
    title: 'Add an answer or candidate',
    description: 'Add an answer to a poll, or a candidate to an election, while it is collecting them (deliberation track, '
      + 'status community_signal). get_proposal shows the list so far.',
    inputSchema: object({
      proposal_id: PROPOSAL_ID,
      label: string('The answer, or the candidate\'s name (up to 200 characters).'),
      self: boolean('Election only: stand as a candidate yourself; `label` is then ignored.'),
    }, ['proposal_id']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/proposals/${id(args, 'proposal_id')}/options`, { json: pick(args, ['label', 'self']) }),
  },
  {
    name: 'remove_proposal_option',
    title: 'Remove an answer or candidate',
    description: 'Take an answer or candidate off the list while it is still being collected. The proposal\'s author may remove '
      + 'any; others only their own.',
    destructive: true,
    inputSchema: object({ proposal_id: PROPOSAL_ID, option_id: integer('The option id, from get_proposal.') }, ['proposal_id', 'option_id']),
    handler: async (ctx, args) =>
      api(ctx, 'DELETE', `/api/proposals/${id(args, 'proposal_id')}/options/${id(args, 'option_id')}`),
  },
  {
    name: 'add_amendment',
    title: 'Propose an amendment',
    description: 'Propose a change to a decision or statute during its deliberation: an improvement (βελτίωση) to the text, or a '
      + 'counter_proposal (αντιπρόταση) that replaces it. For a statute laid out in articles, `articleRef` says which article '
      + 'is changed — get_proposal lists them under `articles`.',
    inputSchema: object({
      proposal_id: PROPOSAL_ID,
      type: oneOf(['improvement', 'counter_proposal'], 'improvement or counter_proposal.'),
      text: string('The amendment: what should change and how.'),
      articleRef: string('For a statute in articles: the `ref` of the article this amendment changes, from `articles` in get_proposal (the article\'s number, e.g. "5"; "preamble" for the text before the first article), or "new" to add an article.'),
      parentAmendmentId: integer('To amend a counter-proposal rather than the proposal itself: that counter-proposal\'s id.'),
    }, ['proposal_id', 'type', 'text']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/proposals/${id(args, 'proposal_id')}/amendments`, {
        json: pick(args, ['type', 'text', 'articleRef', 'parentAmendmentId']),
      }),
  },
  {
    name: 'review_amendment',
    title: 'Accept or reject an amendment',
    description: 'As the proposal\'s author, accept an amendment into the text or reject it with a reason. Rejected amendments '
      + 'go to the members, who can overrule the rejection.',
    inputSchema: object({
      amendment_id: integer('The amendment id, from get_proposal.'),
      decision: oneOf(['accepted', 'rejected'], 'accepted or rejected.'),
      reason: string('Why — shown to the community. Expected with a rejection.'),
    }, ['amendment_id', 'decision']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/amendments/${id(args, 'amendment_id')}/review`, { json: pick(args, ['decision', 'reason']) }),
  },

  // ── Forum (νήμα) ─────────────────────────────────────────────────────────
  {
    name: 'list_forum_topics',
    title: 'List forum topics',
    description: 'The topics of a community\'s forum (νήμα / φόρουμ), liveliest first, pinned ones on top. Each topic names '
      + 'its thematic group (ομάδα), if any, and the members\' stances (agree / disagree / unsure).',
    readOnly: true,
    inputSchema: object({
      community_id: COMMUNITY_ID,
      group_id: integer('Only the topics of this thematic group (from list_groups).'),
      limit: integer('How many topics (default 20).'),
      offset: integer('How many to skip, for paging.'),
    }, ['community_id']),
    handler: async (ctx, args) =>
      api(ctx, 'GET', `/api/communities/${id(args, 'community_id')}/posts`, {
        query: { limit: args.limit, offset: args.offset, group: args.group_id },
      }),
  },
  {
    name: 'get_forum_topic',
    title: 'Read a forum topic',
    description: 'A forum topic with all of its replies.',
    readOnly: true,
    inputSchema: object({ community_id: COMMUNITY_ID, topic_id: integer('The topic id.') }, ['community_id', 'topic_id']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      const topicId = id(args, 'topic_id');
      const thread = await api(ctx, 'GET', `/api/communities/${communityId}/posts/${topicId}`);
      return { ...thread, url: topicUrl(ctx, communityId, topicId) };
    },
  },
  {
    name: 'create_forum_topic',
    title: 'Start a forum topic',
    description: 'Start a topic in a community\'s forum. Needs membership. Posts are spaced at least 20 seconds apart.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      title: string('The topic title, up to 140 characters.', { maxLength: 140 }),
      content: string('The opening post, up to 8,000 characters.', { maxLength: 8000 }),
      pinned: boolean('Pin the topic to the top of the forum (founder or admin only).'),
      group_id: integer('Post inside this thematic group (from list_groups). The member must have joined the group.'),
    }, ['community_id', 'title', 'content']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      const topic = await api(ctx, 'POST', `/api/communities/${communityId}/posts`, {
        json: { title: text(args, 'title'), content: text(args, 'content'), ...(args.group_id != null ? { groupId: Number(args.group_id) } : {}) },
      });
      const out: Record<string, unknown> = { ...topic, url: topicUrl(ctx, communityId, topic.id) };
      if (args.pinned === true) {
        const pinned = await callApi(ctx.user.id, 'POST', `/api/communities/${communityId}/posts/${topic.id}/pin`, { json: { pinned: true } });
        out.pinned = pinned.ok;
        if (!pinned.ok) out.pinError = pinned.data?.message ?? `HTTP ${pinned.status}`;
      }
      return out;
    },
  },
  {
    name: 'reply_to_forum_topic',
    title: 'Reply in a forum topic',
    description: 'Post a reply in a forum topic. Posts are spaced at least 20 seconds apart; a refusal says how long to wait.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      topic_id: integer('The topic (or a reply in it) being answered.'),
      content: string('The reply, up to 8,000 characters.', { maxLength: 8000 }),
    }, ['community_id', 'topic_id', 'content']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/posts`, {
        json: { parentId: id(args, 'topic_id'), content: text(args, 'content') },
      }),
  },
  {
    name: 'edit_forum_post',
    title: 'Edit a forum post',
    description: 'Edit one of the member\'s own forum posts — a topic or a reply.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      post_id: integer('The post id.'),
      content: string('The new text.', { maxLength: 8000 }),
      title: string('A new title (topics only).', { maxLength: 140 }),
    }, ['community_id', 'post_id', 'content']),
    handler: async (ctx, args) =>
      api(ctx, 'PATCH', `/api/communities/${id(args, 'community_id')}/posts/${id(args, 'post_id')}`, {
        json: pick(args, ['content', 'title']),
      }),
  },
  {
    name: 'delete_forum_post',
    title: 'Delete a forum post',
    description: 'Remove one of the member\'s own forum posts. Its replies stay in place.',
    destructive: true,
    inputSchema: object({ community_id: COMMUNITY_ID, post_id: integer('The post id.') }, ['community_id', 'post_id']),
    handler: async (ctx, args) =>
      api(ctx, 'DELETE', `/api/communities/${id(args, 'community_id')}/posts/${id(args, 'post_id')}`),
  },
  {
    name: 'pin_forum_topic',
    title: 'Pin or unpin a forum topic',
    description: 'Pin a topic to the top of the forum, or unpin it. Founder or admin only.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      topic_id: integer('The topic id.'),
      pinned: boolean('true to pin (default), false to unpin.'),
    }, ['community_id', 'topic_id']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/posts/${id(args, 'topic_id')}/pin`, {
        json: { pinned: args.pinned !== false },
      }),
  },
  {
    name: 'link_forum_topic_to_proposal',
    title: 'Link a forum topic to its proposal',
    description: 'Record that a proposal came out of a forum topic, so the topic points to it. The member must be the '
      + 'proposal\'s author, and a topic can be linked once.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      topic_id: integer('The topic id.'),
      proposal_id: PROPOSAL_ID,
    }, ['community_id', 'topic_id', 'proposal_id']),
    handler: async (ctx, args) =>
      api(ctx, 'POST', `/api/communities/${id(args, 'community_id')}/posts/${id(args, 'topic_id')}/link-proposal`, {
        json: { proposalId: id(args, 'proposal_id') },
      }),
  },

  // ── Library (βιβλιοθήκη) ─────────────────────────────────────────────────
  {
    name: 'list_library',
    title: 'List a community\'s library',
    description: 'The documents, videos and audio in a community\'s library (βιβλιοθήκη), pinned items first. Each item\'s file '
      + 'is at `fileUrl`.',
    readOnly: true,
    inputSchema: object({ community_id: COMMUNITY_ID }, ['community_id']),
    handler: async (ctx, args) => {
      const result = await api(ctx, 'GET', `/api/communities/${id(args, 'community_id')}/media`);
      return (result.items ?? []).map((item: any) => ({ ...item, fileUrl: `${ctx.publicUrl}/media/${item.filePath}` }));
    },
  },
  {
    name: 'add_library_item',
    title: 'Add a file to a community\'s library',
    description: 'Put a document, a video or audio into a community\'s library, from a public URL, from text, or from base64 '
      + 'content. For a file that is on the member\'s own computer and too large to send as base64, use '
      + 'create_library_upload_link instead. Needs membership.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      kind: MEDIA_KIND,
      title: string('The name shown in the library, up to 200 characters.'),
      ...UPLOAD_SOURCE,
      pinned: boolean('Pin the item to the top of the library (founder or admin only).'),
    }, ['community_id', 'kind', 'title']),
    handler: async (ctx, args) => {
      const communityId = id(args, 'community_id');
      const item = await uploadFromArgs(ctx, { type: 'community', id: communityId }, args);
      const out: Record<string, unknown> = { ...item, fileUrl: `${ctx.publicUrl}/media/${item.filePath}` };
      if (args.pinned === true) {
        const pinned = await callApi(ctx.user.id, 'PATCH', `/api/communities/${communityId}/media/${item.id}`, { json: { pinned: true } });
        out.pinned = pinned.ok;
        if (!pinned.ok) out.pinError = pinned.data?.message ?? `HTTP ${pinned.status}`;
      }
      return out;
    },
  },
  {
    name: 'create_library_upload_link',
    title: 'Get a link to upload a local file to a library',
    description: 'For a file on the member\'s own computer: returns a single-use URL (valid 30 minutes) that accepts the file '
      + 'with one HTTP PUT, and the curl command that does it. Run that command where the file is; its response is the '
      + 'stored library item.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      kind: MEDIA_KIND,
      title: string('The name shown in the library, up to 200 characters.'),
      filename: string('The file\'s name with its extension, e.g. "assembly.mp4".'),
    }, ['community_id', 'kind', 'title', 'filename']),
    handler: async (ctx, args) => uploadLink(ctx, { type: 'community', id: id(args, 'community_id') }, args),
  },
  {
    name: 'update_library_item',
    title: 'Pin, hide or republish a library item',
    description: 'Pin or unpin a library item, or hide it from the library / publish it again. Pinning and republishing need '
      + 'the founder or admin role; an uploader may hide their own item.',
    inputSchema: object({
      community_id: COMMUNITY_ID,
      item_id: integer('The library item id.'),
      pinned: boolean('Pin (true) or unpin (false).'),
      status: oneOf(['published', 'hidden'], 'published or hidden.'),
    }, ['community_id', 'item_id']),
    handler: async (ctx, args) =>
      api(ctx, 'PATCH', `/api/communities/${id(args, 'community_id')}/media/${id(args, 'item_id')}`, {
        json: pick(args, ['pinned', 'status']),
      }),
  },
  {
    name: 'delete_library_item',
    title: 'Delete a library item',
    description: 'Remove an item and its file from a community\'s library for good.',
    destructive: true,
    inputSchema: object({ community_id: COMMUNITY_ID, item_id: integer('The library item id.') }, ['community_id', 'item_id']),
    handler: async (ctx, args) =>
      api(ctx, 'DELETE', `/api/communities/${id(args, 'community_id')}/media/${id(args, 'item_id')}`),
  },

  // ── Files on a proposal ──────────────────────────────────────────────────
  {
    name: 'list_proposal_media',
    title: 'List a proposal\'s files',
    description: 'The supporting documents, audio and video attached to a proposal.',
    readOnly: true,
    inputSchema: object({ proposal_id: PROPOSAL_ID }, ['proposal_id']),
    handler: async (ctx, args) => api(ctx, 'GET', `/api/proposals/${id(args, 'proposal_id')}/media`),
  },
  {
    name: 'add_proposal_media',
    title: 'Attach a file to a proposal',
    description: 'Attach a supporting document, audio or video to a proposal, from a public URL, from text, or from base64 '
      + 'content. For a large file on the member\'s own computer use create_proposal_upload_link. Needs membership of the '
      + 'proposal\'s community.',
    inputSchema: object({
      proposal_id: PROPOSAL_ID,
      kind: MEDIA_KIND,
      title: string('The name shown with the file, up to 200 characters.'),
      ...UPLOAD_SOURCE,
    }, ['proposal_id', 'kind', 'title']),
    handler: async (ctx, args) => uploadFromArgs(ctx, { type: 'proposal', id: id(args, 'proposal_id') }, args),
  },
  {
    name: 'create_proposal_upload_link',
    title: 'Get a link to upload a local file to a proposal',
    description: 'For a file on the member\'s own computer: returns a single-use URL (valid 30 minutes) that accepts the file '
      + 'with one HTTP PUT, and the curl command that does it.',
    inputSchema: object({
      proposal_id: PROPOSAL_ID,
      kind: MEDIA_KIND,
      title: string('The name shown with the file, up to 200 characters.'),
      filename: string('The file\'s name with its extension.'),
    }, ['proposal_id', 'kind', 'title', 'filename']),
    handler: async (ctx, args) => uploadLink(ctx, { type: 'proposal', id: id(args, 'proposal_id') }, args),
  },
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
