/**
 * Thematic groups (ομάδες) router.
 *
 * ── Who may do what ────────────────────────────────────────────────────────
 * read       whoever may read the community's content (no private groups)
 * create     community members when groupsEnabled; admins/founder only when a
 *            managed community set groupCreationPolicy = 'admins'
 * join/leave any community member, one click — groups are open
 * edit       the group's coordinators
 * roles      coordinators name other coordinators
 * archive    coordinators; in a managed community also its admins/founder
 * stance     group members on group topics, community members elsewhere
 * endorse    open: the topic's author or a coordinator of the group
 *            vote:  the members frozen into the electorate when it opened
 *
 * The group never votes on behalf of the community. An endorsed topic still
 * goes through the ordinary proposal form and the community's own vote.
 */

import type { Express, Response } from 'express';
import { communityRepo, communityForumRepo } from '../storage';
import { requireAuth, requireConsent } from '../auth';
import { canViewCommunityContentById } from '../utils/community-visibility';
import { logger } from '../utils/logger';
import {
  archiveGroup, castEndorsementBallot, communityGroupSettings, createGroup, currentEndorsement,
  endorsementTally, getGroup, groupMembers, groupRole, isEligibleVoter, joinGroup, leaveGroup, listGroups,
  minorityNotes, notifyEndorsementOpened, openEndorsement, proposalGroupOrigin, setGroupRole, setStance,
  settleEndorsement, updateGroup, viewerBallot, withdrawEndorsement,
} from '../utils/community-groups';
import {
  MINORITY_NOTE_MAX, endorsementThreshold, isEndorsementChoice, isTopicStance,
} from '@shared/group-endorsement';

const NAME_MAX = 60;
const DESCRIPTION_MAX = 500;

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** One emoji-ish token, or nothing. Never markup. */
function emojiOf(value: unknown): string | null {
  const s = trimmed(value);
  if (!s || s.length > 8 || /[<>&"'\s]/.test(s)) return null;
  return s;
}

export function registerCommunityGroupRoutes(app: Express) {
  async function readable(communityId: number, userId: number | undefined, res: Response) {
    if (Number.isNaN(communityId)) { res.status(400).json({ message: 'Invalid community id' }); return false; }
    const community = await communityRepo.getCommunity(communityId);
    if (!community) { res.status(404).json({ message: 'Community not found' }); return false; }
    if (!(await canViewCommunityContentById(communityId, userId))) {
      res.status(403).json({ message: 'This community keeps its content to members' });
      return false;
    }
    return true;
  }

  async function isOfficer(communityId: number, userId: number) {
    const role = await communityRepo.getCommunityMemberRole(communityId, userId);
    return role === 'admin' || role === 'founder';
  }

  async function loadGroup(communityIdRaw: string, groupIdRaw: string, res: Response) {
    const communityId = parseInt(communityIdRaw, 10);
    const groupId = parseInt(groupIdRaw, 10);
    if (Number.isNaN(communityId) || Number.isNaN(groupId)) { res.status(400).json({ message: 'Invalid id' }); return null; }
    const group = await getGroup(groupId);
    if (!group || group.communityId !== communityId) { res.status(404).json({ message: 'Group not found' }); return null; }
    return { communityId, groupId, group };
  }

  /** A topic of this community, and its group if it has one. */
  async function loadTopic(communityIdRaw: string, postIdRaw: string, res: Response) {
    const communityId = parseInt(communityIdRaw, 10);
    const postId = parseInt(postIdRaw, 10);
    if (Number.isNaN(communityId) || Number.isNaN(postId)) { res.status(400).json({ message: 'Invalid id' }); return null; }
    const post = await communityForumRepo.getPost(postId);
    if (!post || post.communityId !== communityId || post.parentId != null) {
      res.status(404).json({ message: 'Topic not found' });
      return null;
    }
    const group = post.groupId ? await getGroup(post.groupId) : null;
    return { communityId, postId, post, group };
  }

  // ── Groups ───────────────────────────────────────────────────────────────

  app.get('/api/communities/:id/groups', async (req: any, res) => {
    try {
      const communityId = parseInt(req.params.id, 10);
      if (!(await readable(communityId, req.user?.id, res))) return;
      const settings = await communityGroupSettings(communityId);
      const isMember = req.user ? await communityRepo.isCommunityMember(communityId, req.user.id) : false;
      const officer = req.user ? await isOfficer(communityId, req.user.id) : false;
      const canCreate = !!settings?.groupsEnabled && isMember
        && (settings.type !== 'managed' || settings.groupCreationPolicy !== 'admins' || officer);
      res.json({
        enabled: !!settings?.groupsEnabled,
        canCreate,
        isMember,
        groups: await listGroups(communityId, req.user?.id, req.query.archived === '1'),
      });
    } catch (error) {
      logger.error('[groups] list failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to load groups' });
    }
  });

  app.post('/api/communities/:id/groups', requireAuth, requireConsent, async (req: any, res) => {
    try {
      const communityId = parseInt(req.params.id, 10);
      if (!(await readable(communityId, req.user.id, res))) return;
      if (!(await communityRepo.isCommunityMember(communityId, req.user.id))) {
        return res.status(403).json({ message: 'Must be a community member' });
      }
      const settings = await communityGroupSettings(communityId);
      if (!settings?.groupsEnabled) return res.status(409).json({ message: 'This community has not turned groups on' });
      if (settings.type === 'managed' && settings.groupCreationPolicy === 'admins' && !(await isOfficer(communityId, req.user.id))) {
        return res.status(403).json({ message: 'In this community only the admins create groups' });
      }
      const name = trimmed(req.body?.name);
      const description = trimmed(req.body?.description) || null;
      if (!name) return res.status(400).json({ message: 'A group needs a name' });
      if (name.length > NAME_MAX) return res.status(400).json({ message: `Name must be at most ${NAME_MAX} characters` });
      if (description && description.length > DESCRIPTION_MAX) {
        return res.status(400).json({ message: `Description must be at most ${DESCRIPTION_MAX} characters` });
      }
      try {
        const group = await createGroup({ communityId, userId: req.user.id, name, description, emoji: emojiOf(req.body?.emoji) });
        res.status(201).json(group);
      } catch (err: any) {
        if (String(err?.code) === '23505') return res.status(409).json({ message: 'A group with this name already exists' });
        throw err;
      }
    } catch (error) {
      logger.error('[groups] create failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to create the group' });
    }
  });

  app.get('/api/communities/:id/groups/:groupId', async (req: any, res) => {
    try {
      const found = await loadGroup(req.params.id, req.params.groupId, res);
      if (!found) return;
      if (!(await readable(found.communityId, req.user?.id, res))) return;
      const community = await communityRepo.getCommunity(found.communityId);
      const memberListPublic = (community as any)?.memberListVisibility !== 'members';
      const isCommunityMember = req.user ? await communityRepo.isCommunityMember(found.communityId, req.user.id) : false;
      const members = await groupMembers(found.groupId);
      const role = await groupRole(found.groupId, req.user?.id);
      const officer = req.user ? await isOfficer(found.communityId, req.user.id) : false;
      res.json({
        group: {
          id: found.group.id, communityId: found.communityId, name: found.group.name,
          description: found.group.description, emoji: found.group.emoji,
          archived: found.group.archivedAt != null, createdAt: found.group.createdAt,
        },
        memberCount: members.length,
        // The roster follows the community's own member-list visibility.
        members: memberListPublic || isCommunityMember
          ? members.map((m) => ({ userId: m.userId, role: m.role, name: m.name, username: m.username, profilePicture: m.profilePicture }))
          : members.filter((m) => m.role === 'coordinator').map((m) => ({ userId: m.userId, role: m.role, name: m.name, username: m.username, profilePicture: m.profilePicture })),
        viewerRole: role,
        canJoin: isCommunityMember && !role && found.group.archivedAt == null,
        canManage: role === 'coordinator',
        canArchive: role === 'coordinator' || (community?.type === 'managed' && officer),
        threshold: endorsementThreshold(members.length),
      });
    } catch (error) {
      logger.error('[groups] get failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to load the group' });
    }
  });

  app.patch('/api/communities/:id/groups/:groupId', requireAuth, async (req: any, res) => {
    try {
      const found = await loadGroup(req.params.id, req.params.groupId, res);
      if (!found) return;
      if ((await groupRole(found.groupId, req.user.id)) !== 'coordinator') {
        return res.status(403).json({ message: 'Only the group coordinators can edit it' });
      }
      const changes: { name?: string; description?: string | null; emoji?: string | null } = {};
      if (req.body?.name !== undefined) {
        const name = trimmed(req.body.name);
        if (!name || name.length > NAME_MAX) return res.status(400).json({ message: `Name must be 1–${NAME_MAX} characters` });
        changes.name = name;
      }
      if (req.body?.description !== undefined) {
        const description = trimmed(req.body.description);
        if (description.length > DESCRIPTION_MAX) return res.status(400).json({ message: `Description must be at most ${DESCRIPTION_MAX} characters` });
        changes.description = description || null;
      }
      if (req.body?.emoji !== undefined) changes.emoji = emojiOf(req.body.emoji);
      try {
        res.json(await updateGroup(found.groupId, changes));
      } catch (err: any) {
        if (String(err?.code) === '23505') return res.status(409).json({ message: 'A group with this name already exists' });
        throw err;
      }
    } catch (error) {
      logger.error('[groups] update failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to update the group' });
    }
  });

  app.post('/api/communities/:id/groups/:groupId/archive', requireAuth, async (req: any, res) => {
    try {
      const found = await loadGroup(req.params.id, req.params.groupId, res);
      if (!found) return;
      const community = await communityRepo.getCommunity(found.communityId);
      const allowed = (await groupRole(found.groupId, req.user.id)) === 'coordinator'
        || (community?.type === 'managed' && (await isOfficer(found.communityId, req.user.id)));
      if (!allowed) return res.status(403).json({ message: 'Not authorized' });
      const archived = req.body?.archived !== false;
      try {
        res.json(await archiveGroup(found.groupId, archived));
      } catch (err: any) {
        if (String(err?.code) === '23505') return res.status(409).json({ message: 'A live group already uses this name' });
        throw err;
      }
      logger.info('[groups] archive toggled', { groupId: found.groupId, archived, by: req.user.id });
    } catch (error) {
      logger.error('[groups] archive failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to archive the group' });
    }
  });

  app.post('/api/communities/:id/groups/:groupId/join', requireAuth, requireConsent, async (req: any, res) => {
    try {
      const found = await loadGroup(req.params.id, req.params.groupId, res);
      if (!found) return;
      if (found.group.archivedAt) return res.status(409).json({ message: 'This group is archived' });
      if (!(await communityRepo.isCommunityMember(found.communityId, req.user.id))) {
        return res.status(403).json({ message: 'Join the community first' });
      }
      await joinGroup(found.groupId, req.user.id);
      res.json({ ok: true, role: await groupRole(found.groupId, req.user.id) });
    } catch (error) {
      logger.error('[groups] join failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to join the group' });
    }
  });

  app.post('/api/communities/:id/groups/:groupId/leave', requireAuth, async (req: any, res) => {
    try {
      const found = await loadGroup(req.params.id, req.params.groupId, res);
      if (!found) return;
      await leaveGroup(found.groupId, req.user.id);
      res.json({ ok: true });
    } catch (error) {
      logger.error('[groups] leave failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to leave the group' });
    }
  });

  app.put('/api/communities/:id/groups/:groupId/members/:userId/role', requireAuth, async (req: any, res) => {
    try {
      const found = await loadGroup(req.params.id, req.params.groupId, res);
      if (!found) return;
      if ((await groupRole(found.groupId, req.user.id)) !== 'coordinator') {
        return res.status(403).json({ message: 'Only coordinators name coordinators' });
      }
      const role = req.body?.role;
      if (role !== 'member' && role !== 'coordinator') return res.status(400).json({ message: "role must be 'member' or 'coordinator'" });
      const targetId = parseInt(req.params.userId, 10);
      if (role === 'member' && targetId === req.user.id) {
        const coordinators = (await groupMembers(found.groupId)).filter((m) => m.role === 'coordinator');
        if (coordinators.length <= 1) return res.status(409).json({ message: 'A group needs at least one coordinator' });
      }
      const row = await setGroupRole(found.groupId, targetId, role);
      if (!row) return res.status(404).json({ message: 'Not a member of this group' });
      res.json(row);
    } catch (error) {
      logger.error('[groups] role failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to change the role' });
    }
  });

  // ── Stances on a topic ───────────────────────────────────────────────────

  app.put('/api/communities/:id/posts/:postId/stance', requireAuth, async (req: any, res) => {
    try {
      const found = await loadTopic(req.params.id, req.params.postId, res);
      if (!found) return;
      const { communityId, postId, post, group } = found;
      if (post.deletedAt || post.hiddenAt) return res.status(409).json({ message: 'This topic is closed' });
      if (group) {
        if (!(await groupRole(group.id, req.user.id))) return res.status(403).json({ message: 'Join the group to take a stance' });
      } else if (!(await communityRepo.isCommunityMember(communityId, req.user.id))) {
        return res.status(403).json({ message: 'Must be a community member' });
      }
      const stance = req.body?.stance;
      if (!isTopicStance(stance)) return res.status(400).json({ message: "stance must be 'agree', 'disagree' or 'unsure'" });
      res.json(await setStance(postId, req.user.id, stance));
    } catch (error) {
      logger.error('[groups] stance failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to record the stance' });
    }
  });

  // ── Endorsement: «Να πάει στην κοινότητα;» ──────────────────────────────

  async function endorsementView(postId: number, viewerId?: number) {
    let endorsement = await currentEndorsement(postId);
    if (!endorsement) return null;
    if (endorsement.status === 'open') {
      const status = await settleEndorsement(endorsement);
      if (status !== 'open') endorsement = { ...endorsement, status };
    }
    const tally = await endorsementTally(endorsement.id, endorsement.eligibleCount);
    return {
      id: endorsement.id,
      status: endorsement.status,
      openedBy: endorsement.openedBy,
      openedAt: endorsement.openedAt,
      closesAt: endorsement.closesAt,
      settledAt: endorsement.settledAt,
      tally,
      threshold: endorsementThreshold(endorsement.eligibleCount),
      you: await viewerBallot(endorsement.id, viewerId),
      minority: (await minorityNotes(endorsement.id)).map((n) => ({ userId: n.userId, name: n.name || `@${n.username}`, note: n.note })),
    };
  }

  app.get('/api/communities/:id/posts/:postId/endorsement', async (req: any, res) => {
    try {
      const found = await loadTopic(req.params.id, req.params.postId, res);
      if (!found) return;
      if (!(await readable(found.communityId, req.user?.id, res))) return;
      if (!found.group) return res.json({ endorsement: null, canOpen: false });
      const role = await groupRole(found.group.id, req.user?.id);
      const view = await endorsementView(found.postId, req.user?.id);
      const live = view && (view.status === 'open' || view.status === 'passed');
      const canOpen = !!req.user && !live && !found.post.promotedProposalId && !found.post.deletedAt && !found.post.hiddenAt
        && found.group.archivedAt == null
        && (role === 'coordinator' || (role === 'member' && found.post.authorId === req.user.id));
      res.json({
        endorsement: view,
        canOpen,
        canWithdraw: !!req.user && view?.status === 'open' && (view.openedBy === req.user.id || role === 'coordinator'),
        // Who may turn a passed endorsement into the proposal.
        canPromote: !!req.user && view?.status === 'passed' && !found.post.promotedProposalId
          && (found.post.authorId === req.user.id || role === 'coordinator'),
      });
    } catch (error) {
      logger.error('[groups] get endorsement failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to load the endorsement' });
    }
  });

  app.post('/api/communities/:id/posts/:postId/endorsement', requireAuth, requireConsent, async (req: any, res) => {
    try {
      const found = await loadTopic(req.params.id, req.params.postId, res);
      if (!found) return;
      const { communityId, postId, post, group } = found;
      if (!group) return res.status(400).json({ message: 'Only a group topic is endorsed by a group' });
      if (group.archivedAt) return res.status(409).json({ message: 'This group is archived' });
      if (post.deletedAt || post.hiddenAt) return res.status(409).json({ message: 'This topic is closed' });
      if (post.promotedProposalId) return res.status(409).json({ message: 'This topic already became a proposal' });
      const role = await groupRole(group.id, req.user.id);
      if (!(role === 'coordinator' || (role === 'member' && post.authorId === req.user.id))) {
        return res.status(403).json({ message: 'The topic author or a group coordinator opens the vote' });
      }
      const existing = await currentEndorsement(postId);
      if (existing && (existing.status === 'open' || existing.status === 'passed')) {
        return res.status(409).json({ message: existing.status === 'open' ? 'A vote is already open' : 'The group already endorsed this topic' });
      }
      try {
        const { endorsement, electorate } = await openEndorsement({ groupId: group.id, postId, openedBy: req.user.id, communityId });
        void notifyEndorsementOpened({
          electorate, openedBy: req.user.id, communityId, groupId: group.id, groupName: group.name, postId, title: post.title ?? '',
        }).catch(() => {});
        logger.info('[groups] endorsement opened', { endorsementId: endorsement.id, groupId: group.id, postId, eligible: electorate.length });
        res.status(201).json(await endorsementView(postId, req.user.id));
      } catch (err: any) {
        if (String(err?.code) === '23505') return res.status(409).json({ message: 'A vote is already open' });
        throw err;
      }
    } catch (error) {
      logger.error('[groups] open endorsement failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to open the vote' });
    }
  });

  app.put('/api/communities/:id/posts/:postId/endorsement/ballot', requireAuth, async (req: any, res) => {
    try {
      const found = await loadTopic(req.params.id, req.params.postId, res);
      if (!found) return;
      const endorsement = await currentEndorsement(found.postId);
      if (!endorsement || endorsement.status !== 'open') return res.status(409).json({ message: 'No open vote on this topic' });
      if (endorsement.closesAt.getTime() <= Date.now()) {
        await settleEndorsement(endorsement);
        return res.status(409).json({ message: 'The vote has closed' });
      }
      if (!(await isEligibleVoter(endorsement.id, req.user.id))) {
        return res.status(403).json({ message: 'Only the members of the group when the vote opened can vote' });
      }
      if (!(await communityRepo.isCommunityMember(found.communityId, req.user.id))) {
        return res.status(403).json({ message: 'Must be a community member' });
      }
      const choice = req.body?.choice;
      if (!isEndorsementChoice(choice)) return res.status(400).json({ message: "choice must be 'yes', 'no' or 'abstain'" });
      const note = trimmed(req.body?.note) || null;
      if (note && note.length > MINORITY_NOTE_MAX) {
        return res.status(400).json({ message: `A minority opinion must be at most ${MINORITY_NOTE_MAX} characters` });
      }
      await castEndorsementBallot(endorsement.id, req.user.id, choice, note);
      await settleEndorsement(endorsement);
      res.json(await endorsementView(found.postId, req.user.id));
    } catch (error) {
      logger.error('[groups] ballot failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to record the vote' });
    }
  });

  /** A minority opinion can still be written after a vote passes. */
  app.put('/api/communities/:id/posts/:postId/endorsement/note', requireAuth, async (req: any, res) => {
    try {
      const found = await loadTopic(req.params.id, req.params.postId, res);
      if (!found) return;
      const endorsement = await currentEndorsement(found.postId);
      if (!endorsement) return res.status(404).json({ message: 'No vote on this topic' });
      const mine = await viewerBallot(endorsement.id, req.user.id);
      if (!mine?.eligible || mine.choice !== 'no') return res.status(403).json({ message: 'Only those who voted no add a minority opinion' });
      const note = trimmed(req.body?.note);
      if (note.length > MINORITY_NOTE_MAX) return res.status(400).json({ message: `At most ${MINORITY_NOTE_MAX} characters` });
      await castEndorsementBallot(endorsement.id, req.user.id, 'no', note || null);
      res.json(await endorsementView(found.postId, req.user.id));
    } catch (error) {
      logger.error('[groups] note failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to save the opinion' });
    }
  });

  app.delete('/api/communities/:id/posts/:postId/endorsement', requireAuth, async (req: any, res) => {
    try {
      const found = await loadTopic(req.params.id, req.params.postId, res);
      if (!found || !found.group) return found ? res.status(400).json({ message: 'Not a group topic' }) : undefined;
      const endorsement = await currentEndorsement(found.postId);
      if (!endorsement || endorsement.status !== 'open') return res.status(409).json({ message: 'No open vote on this topic' });
      const role = await groupRole(found.group.id, req.user.id);
      if (endorsement.openedBy !== req.user.id && role !== 'coordinator') return res.status(403).json({ message: 'Not authorized' });
      await withdrawEndorsement(endorsement.id);
      res.json({ ok: true });
    } catch (error) {
      logger.error('[groups] withdraw failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to withdraw the vote' });
    }
  });

  // ── The badge on a proposal that came from a group ──────────────────────

  app.get('/api/proposals/:id/group-origin', async (req: any, res) => {
    try {
      const proposalId = parseInt(req.params.id, 10);
      if (Number.isNaN(proposalId)) return res.status(400).json({ message: 'Invalid id' });
      const origin = await proposalGroupOrigin(proposalId);
      if (!origin) return res.json(null);
      if (!(await canViewCommunityContentById(origin.communityId, req.user?.id))) return res.json(null);
      res.json(origin);
    } catch (error) {
      logger.error('[groups] origin failed', { err: (error as any)?.message });
      res.status(500).json({ message: 'Failed to load the origin' });
    }
  });
}
