/**
 * Thematic groups (ομάδες) — data access and the endorsement lifecycle.
 *
 * A group is a topic room inside a community: its topics live in the
 * community forum with a group_id. The group discusses; the community votes.
 * A group topic becomes a proposal through the group only after 50%+1 of the
 * group's members (frozen when the endorsement opened) endorse it — see
 * shared/group-endorsement.ts.
 *
 * Who may do what lives in server/routers/community-groups.ts; this file only
 * reads and writes, plus the settle step, which has to be the same wherever a
 * vote is looked at.
 */

import { db } from '../db';
import {
  communities, communityGroups, communityGroupMembers, communityMembers, communityPosts,
  communityPostStances, groupEndorsements, groupEndorsementVoters, proposals, users,
  type CommunityGroup, type GroupEndorsement,
} from '@shared/schema';
import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  ENDORSEMENT_DAYS, endorsementOutcome, endorsementThreshold,
  type EndorsementChoice, type TopicStance,
} from '@shared/group-endorsement';
import { createNotification } from './notifications';
import { logger } from './logger';

export type GroupRole = 'member' | 'coordinator';

export interface GroupSummary {
  id: number;
  communityId: number;
  name: string;
  description: string | null;
  emoji: string | null;
  memberCount: number;
  topicCount: number;
  openEndorsements: number;
  archived: boolean;
  lastActivityAt: string;
  createdAt: string;
  viewerRole: GroupRole | null;
}

const iso = (value: unknown): string => (value instanceof Date ? value.toISOString() : String(value ?? ''));

export async function getGroup(groupId: number): Promise<CommunityGroup | undefined> {
  const [row] = await db.select().from(communityGroups).where(eq(communityGroups.id, groupId));
  return row;
}

export async function groupRole(groupId: number, userId: number | undefined): Promise<GroupRole | null> {
  if (!userId) return null;
  const [row] = await db.select({ role: communityGroupMembers.role }).from(communityGroupMembers)
    .where(and(eq(communityGroupMembers.groupId, groupId), eq(communityGroupMembers.userId, userId)));
  return (row?.role as GroupRole | undefined) ?? null;
}

export async function listGroups(communityId: number, viewerId?: number, includeArchived = false): Promise<GroupSummary[]> {
  const rows = await db.select().from(communityGroups)
    .where(includeArchived
      ? eq(communityGroups.communityId, communityId)
      : and(eq(communityGroups.communityId, communityId), isNull(communityGroups.archivedAt)))
    .orderBy(desc(communityGroups.lastActivityAt));
  if (rows.length === 0) return [];
  const ids = rows.map((g) => g.id);

  const [memberCounts, topicCounts, openCounts, mine] = await Promise.all([
    db.select({ groupId: communityGroupMembers.groupId, n: sql<number>`count(*)::int` })
      .from(communityGroupMembers).where(inArray(communityGroupMembers.groupId, ids))
      .groupBy(communityGroupMembers.groupId),
    db.select({ groupId: communityPosts.groupId, n: sql<number>`count(*)::int` })
      .from(communityPosts)
      .where(and(inArray(communityPosts.groupId, ids), isNull(communityPosts.parentId), isNull(communityPosts.deletedAt)))
      .groupBy(communityPosts.groupId),
    db.select({ groupId: groupEndorsements.groupId, n: sql<number>`count(*)::int` })
      .from(groupEndorsements)
      .where(and(inArray(groupEndorsements.groupId, ids), eq(groupEndorsements.status, 'open')))
      .groupBy(groupEndorsements.groupId),
    viewerId
      ? db.select({ groupId: communityGroupMembers.groupId, role: communityGroupMembers.role })
        .from(communityGroupMembers)
        .where(and(inArray(communityGroupMembers.groupId, ids), eq(communityGroupMembers.userId, viewerId)))
      : Promise.resolve([] as Array<{ groupId: number; role: string }>),
  ]);
  const count = (list: Array<{ groupId: number | null; n: number }>) =>
    new Map(list.map((r) => [r.groupId as number, Number(r.n)]));
  const members = count(memberCounts);
  const topics = count(topicCounts);
  const open = count(openCounts);
  const roles = new Map(mine.map((r) => [r.groupId, r.role as GroupRole]));

  return rows.map((g) => ({
    id: g.id,
    communityId: g.communityId,
    name: g.name,
    description: g.description,
    emoji: g.emoji,
    memberCount: members.get(g.id) ?? 0,
    topicCount: topics.get(g.id) ?? 0,
    openEndorsements: open.get(g.id) ?? 0,
    archived: g.archivedAt != null,
    lastActivityAt: iso(g.lastActivityAt),
    createdAt: iso(g.createdAt),
    viewerRole: roles.get(g.id) ?? null,
  }));
}

export async function groupMembers(groupId: number) {
  return db.select({
    userId: communityGroupMembers.userId,
    role: communityGroupMembers.role,
    joinedAt: communityGroupMembers.joinedAt,
    name: users.name,
    username: users.username,
    profilePicture: users.profilePicture,
  }).from(communityGroupMembers)
    .innerJoin(users, eq(users.id, communityGroupMembers.userId))
    .where(eq(communityGroupMembers.groupId, groupId))
    .orderBy(desc(communityGroupMembers.role), asc(communityGroupMembers.joinedAt));
}

export async function createGroup(params: {
  communityId: number; userId: number; name: string; description: string | null; emoji: string | null;
}): Promise<CommunityGroup> {
  return db.transaction(async (tx) => {
    const [group] = await tx.insert(communityGroups).values({
      communityId: params.communityId,
      name: params.name,
      description: params.description,
      emoji: params.emoji,
      createdBy: params.userId,
    }).returning();
    await tx.insert(communityGroupMembers).values({ groupId: group.id, userId: params.userId, role: 'coordinator' });
    return group;
  });
}

export async function updateGroup(groupId: number, changes: Partial<Pick<CommunityGroup, 'name' | 'description' | 'emoji'>>) {
  const [row] = await db.update(communityGroups).set(changes).where(eq(communityGroups.id, groupId)).returning();
  return row;
}

export async function archiveGroup(groupId: number, archived: boolean) {
  const [row] = await db.update(communityGroups)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(communityGroups.id, groupId)).returning();
  if (archived) {
    // An archived group sends nothing more: open endorsements are withdrawn.
    await db.update(groupEndorsements).set({ status: 'withdrawn', settledAt: new Date() })
      .where(and(eq(groupEndorsements.groupId, groupId), eq(groupEndorsements.status, 'open')));
  }
  return row;
}

export async function joinGroup(groupId: number, userId: number) {
  await db.insert(communityGroupMembers).values({ groupId, userId, role: 'member' }).onConflictDoNothing();
}

/**
 * Leave a group. A group is never left without a coordinator while it has
 * members: the longest-standing member takes over.
 */
export async function leaveGroup(groupId: number, userId: number) {
  await db.transaction(async (tx) => {
    await tx.delete(communityGroupMembers)
      .where(and(eq(communityGroupMembers.groupId, groupId), eq(communityGroupMembers.userId, userId)));
    const [coordinator] = await tx.select({ id: communityGroupMembers.id }).from(communityGroupMembers)
      .where(and(eq(communityGroupMembers.groupId, groupId), eq(communityGroupMembers.role, 'coordinator'))).limit(1);
    if (!coordinator) {
      const [oldest] = await tx.select({ id: communityGroupMembers.id }).from(communityGroupMembers)
        .where(eq(communityGroupMembers.groupId, groupId)).orderBy(asc(communityGroupMembers.joinedAt)).limit(1);
      if (oldest) await tx.update(communityGroupMembers).set({ role: 'coordinator' }).where(eq(communityGroupMembers.id, oldest.id));
    }
  });
}

export async function setGroupRole(groupId: number, userId: number, role: GroupRole) {
  const [row] = await db.update(communityGroupMembers).set({ role })
    .where(and(eq(communityGroupMembers.groupId, groupId), eq(communityGroupMembers.userId, userId))).returning();
  return row;
}

export async function touchGroup(groupId: number | null | undefined) {
  if (!groupId) return;
  await db.update(communityGroups).set({ lastActivityAt: new Date() }).where(eq(communityGroups.id, groupId));
}

export async function groupNames(ids: number[]): Promise<Map<number, { name: string; emoji: string | null }>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: communityGroups.id, name: communityGroups.name, emoji: communityGroups.emoji })
    .from(communityGroups).where(inArray(communityGroups.id, ids));
  return new Map(rows.map((r) => [r.id, { name: r.name, emoji: r.emoji }]));
}

// ── Stances ────────────────────────────────────────────────────────────────

export type StanceTally = Record<TopicStance, number>;

export async function stanceTallies(postIds: number[], viewerId?: number) {
  const tallies = new Map<number, StanceTally>();
  const mine = new Map<number, TopicStance>();
  if (postIds.length === 0) return { tallies, mine };
  const rows = await db.select({
    postId: communityPostStances.postId, stance: communityPostStances.stance, n: sql<number>`count(*)::int`,
  }).from(communityPostStances).where(inArray(communityPostStances.postId, postIds))
    .groupBy(communityPostStances.postId, communityPostStances.stance);
  for (const row of rows) {
    const entry = tallies.get(row.postId) ?? { agree: 0, disagree: 0, unsure: 0 };
    entry[row.stance as TopicStance] = Number(row.n);
    tallies.set(row.postId, entry);
  }
  if (viewerId) {
    const own = await db.select({ postId: communityPostStances.postId, stance: communityPostStances.stance })
      .from(communityPostStances)
      .where(and(inArray(communityPostStances.postId, postIds), eq(communityPostStances.userId, viewerId)));
    for (const row of own) mine.set(row.postId, row.stance as TopicStance);
  }
  return { tallies, mine };
}

/** Set a stance; the same stance again withdraws it. */
export async function setStance(postId: number, userId: number, stance: TopicStance) {
  const [existing] = await db.select().from(communityPostStances)
    .where(and(eq(communityPostStances.postId, postId), eq(communityPostStances.userId, userId)));
  if (existing && existing.stance === stance) {
    await db.delete(communityPostStances).where(eq(communityPostStances.id, existing.id));
  } else if (existing) {
    await db.update(communityPostStances).set({ stance }).where(eq(communityPostStances.id, existing.id));
  } else {
    await db.insert(communityPostStances).values({ postId, userId, stance });
  }
  const { tallies, mine } = await stanceTallies([postId], userId);
  return { stances: tallies.get(postId) ?? { agree: 0, disagree: 0, unsure: 0 }, yourStance: mine.get(postId) ?? null };
}

// ── Endorsements ───────────────────────────────────────────────────────────

/** The live endorsement of a topic (open or passed), else the latest one. */
export async function currentEndorsement(postId: number): Promise<GroupEndorsement | null> {
  const [row] = await db.select().from(groupEndorsements)
    .where(eq(groupEndorsements.postId, postId))
    .orderBy(sql`case when ${groupEndorsements.status} in ('open','passed') then 0 else 1 end`, desc(groupEndorsements.openedAt))
    .limit(1);
  return row ?? null;
}

export async function endorsementTally(endorsementId: number, eligible: number) {
  const rows = await db.select({ choice: groupEndorsementVoters.choice, n: sql<number>`count(*)::int` })
    .from(groupEndorsementVoters).where(eq(groupEndorsementVoters.endorsementId, endorsementId))
    .groupBy(groupEndorsementVoters.choice);
  const get = (c: string) => Number(rows.find((r) => r.choice === c)?.n ?? 0);
  return { eligible, yes: get('yes'), no: get('no'), abstain: get('abstain') };
}

/**
 * Open an endorsement on a group topic. The electorate is written now, one
 * row per current group member who is still a member of the community.
 */
export async function openEndorsement(params: { groupId: number; postId: number; openedBy: number; communityId: number }) {
  return db.transaction(async (tx) => {
    const electorate = await tx.select({ userId: communityGroupMembers.userId }).from(communityGroupMembers)
      .innerJoin(communityMembers, and(
        eq(communityMembers.userId, communityGroupMembers.userId),
        eq(communityMembers.communityId, params.communityId),
      ))
      .where(eq(communityGroupMembers.groupId, params.groupId));
    const closesAt = new Date(Date.now() + ENDORSEMENT_DAYS * 24 * 3600_000);
    const [endorsement] = await tx.insert(groupEndorsements).values({
      groupId: params.groupId,
      postId: params.postId,
      openedBy: params.openedBy,
      closesAt,
      eligibleCount: electorate.length,
    }).returning();
    if (electorate.length > 0) {
      await tx.insert(groupEndorsementVoters).values(electorate.map((m) => ({ endorsementId: endorsement.id, userId: m.userId })));
    }
    return { endorsement, electorate: electorate.map((m) => m.userId) };
  });
}

export async function isEligibleVoter(endorsementId: number, userId: number): Promise<boolean> {
  const [row] = await db.select({ id: groupEndorsementVoters.id }).from(groupEndorsementVoters)
    .where(and(eq(groupEndorsementVoters.endorsementId, endorsementId), eq(groupEndorsementVoters.userId, userId)));
  return !!row;
}

export async function castEndorsementBallot(endorsementId: number, userId: number, choice: EndorsementChoice, note: string | null) {
  await db.update(groupEndorsementVoters)
    .set({ choice, note: choice === 'no' ? note : null, votedAt: new Date() })
    .where(and(eq(groupEndorsementVoters.endorsementId, endorsementId), eq(groupEndorsementVoters.userId, userId)));
}

export async function viewerBallot(endorsementId: number, userId?: number) {
  if (!userId) return null;
  const [row] = await db.select({ choice: groupEndorsementVoters.choice, note: groupEndorsementVoters.note })
    .from(groupEndorsementVoters)
    .where(and(eq(groupEndorsementVoters.endorsementId, endorsementId), eq(groupEndorsementVoters.userId, userId)));
  return row ? { eligible: true, choice: (row.choice as EndorsementChoice | null) ?? null, note: row.note } : { eligible: false, choice: null, note: null };
}

/** Minority opinions, signed: a dissent that travels with the proposal. */
export async function minorityNotes(endorsementId: number) {
  return db.select({
    userId: groupEndorsementVoters.userId, note: groupEndorsementVoters.note,
    name: users.name, username: users.username,
  }).from(groupEndorsementVoters)
    .innerJoin(users, eq(users.id, groupEndorsementVoters.userId))
    .where(and(
      eq(groupEndorsementVoters.endorsementId, endorsementId),
      eq(groupEndorsementVoters.choice, 'no'),
      sql`coalesce(trim(${groupEndorsementVoters.note}), '') <> ''`,
    ))
    .orderBy(asc(groupEndorsementVoters.votedAt));
}

export async function withdrawEndorsement(endorsementId: number) {
  await db.update(groupEndorsements).set({ status: 'withdrawn', settledAt: new Date() })
    .where(and(eq(groupEndorsements.id, endorsementId), eq(groupEndorsements.status, 'open')));
}

/**
 * Settle an endorsement if its outcome is known. Idempotent: the status
 * update is conditional on 'open', so two concurrent settles notify once.
 */
export async function settleEndorsement(endorsement: GroupEndorsement): Promise<GroupEndorsement['status']> {
  if (endorsement.status !== 'open') return endorsement.status;
  const tally = await endorsementTally(endorsement.id, endorsement.eligibleCount);
  const outcome = endorsementOutcome(tally, endorsement.closesAt.getTime() <= Date.now());
  if (outcome === 'open') return 'open';

  const [updated] = await db.update(groupEndorsements).set({ status: outcome, settledAt: new Date() })
    .where(and(eq(groupEndorsements.id, endorsement.id), eq(groupEndorsements.status, 'open'))).returning();
  if (!updated) return (await db.select().from(groupEndorsements).where(eq(groupEndorsements.id, endorsement.id)))[0]?.status ?? outcome;

  logger.info('[groups] endorsement settled', { endorsementId: endorsement.id, outcome, ...tally });
  void notifySettled(updated, tally.yes).catch(() => { /* a missed notification never undoes the result */ });
  return outcome;
}

async function notifySettled(endorsement: GroupEndorsement, yes: number) {
  const [post] = await db.select({ authorId: communityPosts.authorId, title: communityPosts.title, communityId: communityPosts.communityId })
    .from(communityPosts).where(eq(communityPosts.id, endorsement.postId));
  const group = await getGroup(endorsement.groupId);
  if (!post || !group) return;
  const passed = endorsement.status === 'passed';
  const recipients = new Set<number>([post.authorId, endorsement.openedBy]);
  for (const userId of recipients) {
    await createNotification({
      userId,
      type: 'proposal_advanced',
      title: passed ? `Η ομάδα «${group.name}» ενέκρινε το θέμα` : `Η ομάδα «${group.name}» δεν ενέκρινε το θέμα`,
      message: passed
        ? `«${post.title ?? ''}»: ${yes} από ${endorsement.eligibleCount} μέλη υπέρ. Μπορεί πλέον να γίνει θέμα για όλη την κοινότητα.`
        : `«${post.title ?? ''}»: ${yes} από ${endorsement.eligibleCount} μέλη υπέρ, χρειάζονταν ${endorsementThreshold(endorsement.eligibleCount)}.`,
      communityId: post.communityId,
      actionUrl: `/communities/${post.communityId}?tab=groups&group=${group.id}&post=${endorsement.postId}`,
    });
  }
}

export async function notifyEndorsementOpened(params: {
  electorate: number[]; openedBy: number; communityId: number; groupId: number; groupName: string; postId: number; title: string;
}) {
  for (const userId of params.electorate) {
    if (userId === params.openedBy) continue;
    await createNotification({
      userId,
      type: 'vote_started',
      title: `Ψηφοφορία στην ομάδα «${params.groupName}»`,
      message: `Να πάει το «${params.title}» σε όλη την κοινότητα; Χρειάζεται το 50%+1 των μελών της ομάδας.`,
      communityId: params.communityId,
      actionUrl: `/communities/${params.communityId}?tab=groups&group=${params.groupId}&post=${params.postId}`,
    }).catch(() => {});
  }
}

/** Backstop for endorsements nobody looks at after their deadline. */
export async function sweepEndorsements(): Promise<number> {
  const due = await db.select().from(groupEndorsements)
    .where(and(eq(groupEndorsements.status, 'open'), lte(groupEndorsements.closesAt, new Date())));
  let settled = 0;
  for (const endorsement of due) {
    if ((await settleEndorsement(endorsement)) !== 'open') settled += 1;
  }
  return settled;
}

/** What a proposal shows about the group it came from. */
export async function proposalGroupOrigin(proposalId: number) {
  const [proposal] = await db.select({
    originGroupId: proposals.originGroupId, originEndorsementId: proposals.originEndorsementId, communityId: proposals.communityId,
  }).from(proposals).where(eq(proposals.id, proposalId));
  if (!proposal?.originGroupId || !proposal.originEndorsementId) return null;
  const group = await getGroup(proposal.originGroupId);
  const [endorsement] = await db.select().from(groupEndorsements).where(eq(groupEndorsements.id, proposal.originEndorsementId));
  if (!group || !endorsement) return null;
  const tally = await endorsementTally(endorsement.id, endorsement.eligibleCount);
  return {
    communityId: proposal.communityId,
    group: { id: group.id, name: group.name, emoji: group.emoji },
    postId: endorsement.postId,
    tally,
    threshold: endorsementThreshold(endorsement.eligibleCount),
    settledAt: endorsement.settledAt ? iso(endorsement.settledAt) : null,
    minority: (await minorityNotes(endorsement.id)).map((n) => ({ name: n.name || `@${n.username}`, note: n.note })),
  };
}

export async function communityGroupSettings(communityId: number) {
  const [row] = await db.select({
    groupsEnabled: communities.groupsEnabled, groupCreationPolicy: communities.groupCreationPolicy, type: communities.type,
  }).from(communities).where(eq(communities.id, communityId));
  return row ?? null;
}

export async function linkProposalOrigin(proposalId: number, groupId: number, endorsementId: number) {
  await db.update(proposals).set({ originGroupId: groupId, originEndorsementId: endorsementId }).where(eq(proposals.id, proposalId));
}
