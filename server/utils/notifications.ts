/**
 * Sortition Notification System
 * 
 * Creates and manages notifications for sortition lifecycle events:
 * - sortition_assigned: User selected for a sortition body
 * - sortition_deadline: Deadline approaching for sortition response
 * - sortition_reminder: Reminder to complete sortition assignment
 * - proposal_advanced: Proposal moved to next stage
 * - amendment_ready: Amendments ready for review
 * - vote_started: Voting opened on a proposal
 */

import { db } from '../db';
import { sql } from 'drizzle-orm';
import { sortitionNotifications } from '@shared/schema';
import { createHash } from 'node:crypto';
import { notificationBus } from './notification-bus';
import { pushToUsers } from './push-client';
import { enqueueJurorEmail, enqueueOptionalEmail, type OptionalTemplate } from './email-service';
import { emailCategoryForNotification } from '@shared/email-categories';

// ─── Notification Types ─────────────────────────────────────────────────────

export type NotificationType =
  | 'sortition_assigned'
  | 'sortition_deadline'
  | 'sortition_reminder'
  | 'proposal_advanced'
  | 'amendment_ready'
  | 'vote_started'
  | 'conference_scheduled'
  | 'conference_starting'
  | 'sortition_room_opened'
  | 'new_proposal'
  | 'new_media'
  | 'file_lost'
  | 'deliberation_reminder'
  | 'community_invite'
  // A reply to a topic you started in a community forum. Only the topic's
  // author is told, and only about their own topic: a forum that notifies
  // every participant on every message teaches people to switch the bell off.
  | 'forum_reply'
  // Removed from a community, or a vote on removing someone opened/closed.
  | 'community_membership'
  // Platform-wide announcement: a change to how the platform itself works,
  // addressed to every member rather than to a proposal or a body.
  | 'platform_update';

interface CreateNotificationParams {
  userId: number;
  type: NotificationType;
  title: string;
  message?: string;
  sortitionBodyId?: number;
  proposalId?: number;
  communityId?: number;
  actionUrl?: string;
}

// ─── Core: Create Notification ──────────────────────────────────────────────

export async function createNotification(params: CreateNotificationParams): Promise<void> {
  // Check user preferences before sending
  const prefs = await getUserPreferences(params.userId);
  if (prefs && !isNotificationEnabled(prefs, params.type)) {
    return; // User opted out of this notification type
  }

  await db.insert(sortitionNotifications).values({
    userId: params.userId,
    type: params.type,
    title: params.title,
    message: params.message ?? null,
    sortitionBodyId: params.sortitionBodyId ?? null,
    proposalId: params.proposalId ?? null,
    communityId: params.communityId ?? null,
    actionUrl: params.actionUrl ?? null,
  });

  notificationBus.publish({
    userId: params.userId,
    type: params.type,
    title: params.title,
    message: params.message ?? null,
    sortitionBodyId: params.sortitionBodyId ?? null,
    proposalId: params.proposalId ?? null,
    communityId: params.communityId ?? null,
    actionUrl: params.actionUrl ?? null,
    createdAt: new Date().toISOString(),
  });

  // Fan out to Web Push subscriptions so opted-in browsers get a real OS
  // notification even when the tab is closed. Silent no-op if VAPID isn't
  // configured or the user has no active subscription.
  void pushToUsers([params.userId], {
    title: params.title,
    body: params.message ?? '',
    url: params.actionUrl ?? '/notifications',
    tag: `agorax-${params.type}-${params.proposalId ?? params.sortitionBodyId ?? 'x'}`,
  });

  void queueEmailFor(params);
}

// ─── Email fan-out ──────────────────────────────────────────────────────────

const EMAIL_TEMPLATE_FOR: Readonly<Record<string, OptionalTemplate>> = {
  new_proposal: 'community_proposal',
  vote_started: 'voting_open',
  proposal_advanced: 'proposal_update',
  amendment_ready: 'proposal_update',
  deliberation_reminder: 'proposal_update',
};

/**
 * Queue the email twin of an in-app notification, if this type has one.
 *
 * Reached only after the in-app preference gate above, deliberately: a member
 * who switched a notification type off should not keep receiving it by mail.
 * The email-specific switches in /notifications/settings narrow further from
 * there — they never widen.
 *
 * Nothing is decided here beyond "is there an email for this type at all".
 * Whether the member wants it is re-read by the worker at send time.
 */
async function queueEmailFor(params: CreateNotificationParams): Promise<void> {
  const category = emailCategoryForNotification(params.type);
  const template = EMAIL_TEMPLATE_FOR[params.type];
  if (!category || !template) return;

  try {
    // Same member, same subject, same wording, same day → one email. The
    // amendment fan-out rolls a single row forward for a whole day and the
    // phase sweep runs on a timer; without a day bucket in the key, a busy
    // proposal would mail its community on every pass.
    const subjectId = params.proposalId ?? params.sortitionBodyId ?? 0;
    const titleFingerprint = createHash('sha256')
      .update(params.title)
      .digest('hex')
      .slice(0, 12);
    const day = new Date().toISOString().slice(0, 10);

    await enqueueOptionalEmail({
      userId: params.userId,
      template,
      category,
      idempotencyKey: `${params.type}:${params.userId}:${subjectId}:${titleFingerprint}:${day}`,
      subjectLine: params.message?.trim() || params.title,
      actionPath: params.actionUrl ?? '/notifications',
      updateLine: params.title,
    });
  } catch {
    // An email that could not be queued must never take the in-app
    // notification down with it — the bell is the primary channel.
  }
}

// ─── Batch: Notify Community of New Proposal ────────────────────────────────

export async function notifyNewProposal(
  proposalId: number,
  communityId: number,
  proposalQuestion: string,
  authorUserId: number,
  opts: { kind?: string | null; collecting?: boolean } = {},
): Promise<number> {
  // Also into the community's Discord channel, if it has one. Never awaited.
  void import('./discord').then((d) => d.announceNewProposal(proposalId, { collecting: opts.collecting })).catch(() => {});
  const members = await db.execute(sql`
    SELECT cm.user_id FROM community_members cm
    WHERE cm.community_id = ${communityId} AND cm.user_id <> ${authorUserId}
  `);
  let notified = 0;
  const short = proposalQuestion.length > 120
    ? proposalQuestion.slice(0, 117) + '…'
    : proposalQuestion;
  for (const member of members.rows) {
    const userId = member.user_id as number;
    await createNotification({
      userId,
      type: 'new_proposal',
      // An election or a poll opening its list asks members to add to it.
      title: opts.collecting && opts.kind === 'election'
        ? 'Άνοιξαν οι υποψηφιότητες — δηλώστε ή προτείνετε'
        : opts.collecting && opts.kind === 'poll'
          ? 'Νέα δημοσκόπηση — προτείνετε απαντήσεις'
          : 'Νέα πρόταση στην κοινότητά σου',
      message: short,
      proposalId,
      communityId,
      actionUrl: `/proposals/${proposalId}`,
    });
    notified++;
  }
  return notified;
}

// ─── Batch: Notify Community of New Media on a Proposal ─────────────────────

export async function notifyNewMedia(
  proposalId: number,
  communityId: number,
  kind: 'podcast' | 'video' | 'document',
  uploaderUserId: number,
  proposalQuestion: string,
): Promise<number> {
  const members = await db.execute(sql`
    SELECT cm.user_id FROM community_members cm
    WHERE cm.community_id = ${communityId} AND cm.user_id <> ${uploaderUserId}
  `);
  let notified = 0;
  const label = kind === 'podcast' ? 'podcast' : kind === 'video' ? 'βίντεο' : 'έγγραφο';
  const short = proposalQuestion.length > 100
    ? proposalQuestion.slice(0, 97) + '…'
    : proposalQuestion;
  for (const member of members.rows) {
    const userId = member.user_id as number;
    await createNotification({
      userId,
      type: 'new_media',
      title: `Νέο ${label} σε πρόταση`,
      message: short,
      proposalId,
      communityId,
      actionUrl: `/proposals/${proposalId}`,
    });
    notified++;
  }
  return notified;
}

// ─── Personal: Notify uploader their file was lost ──────────────────────────

export async function notifyFileLost(
  uploaderId: number,
  proposalId: number,
  kind: 'podcast' | 'video' | 'document',
): Promise<void> {
  const label = kind === 'podcast' ? 'podcast' : kind === 'video' ? 'βίντεο' : 'έγγραφο';
  await createNotification({
    userId: uploaderId,
    type: 'file_lost',
    title: `Το αρχείο ${label} σας χάθηκε`,
    message: 'Το αρχείο σας δεν βρέθηκε στον διακομιστή (πιθανώς λόγω επανεκκίνησης). Παρακαλώ ανεβάστε ξανά.',
    proposalId,
    actionUrl: `/proposals/${proposalId}`,
  });
}

// ─── Batch: Notify Sortition Members ────────────────────────────────────────

/**
 * Where a drawn member acts. A jury writing a final text works on the
 * proposal's jury page; any other body opens on its ceremony page, which
 * shows who was drawn and links each member to their assignment.
 * (`/sortition/:id` is the scoring page and takes an assignment id, not a
 * body id.)
 */
function sortitionActionUrl(bodyId: number, proposalId: number | null, purpose: unknown): string {
  return proposalId && purpose === 'text_synthesis'
    ? `/proposals/${proposalId}/sortition`
    : `/sortition/${bodyId}/ceremony`;
}

export async function notifySortitionMembers(
  bodyId: number,
  communityId: number,
  proposalId: number | null,
  responseHours: number
): Promise<number> {
  // Get all members of the sortition body
  const members = await db.execute(sql`
    SELECT sm.user_id FROM sortition_members sm
    WHERE sm.body_id = ${bodyId}
  `);
  const body = await db.execute(sql`SELECT purpose FROM sortition_bodies WHERE id = ${bodyId}`);
  const purpose = body.rows[0]?.purpose;
  const writesText = !!proposalId && purpose === 'text_synthesis';
  const actionUrl = sortitionActionUrl(bodyId, proposalId, purpose);

  // Plain text for the email's body; the address is read when it is sent.
  const community = await db.execute(sql`SELECT name FROM communities WHERE id = ${communityId}`);
  const communityName = (community.rows[0]?.name as string | undefined) ?? undefined;
  const proposal = writesText
    ? await db.execute(sql`SELECT question FROM proposals WHERE id = ${proposalId}`)
    : null;
  const subjectLine = (proposal?.rows[0]?.question as string | undefined) ?? undefined;

  let notified = 0;

  for (const member of members.rows) {
    const userId = member.user_id as number;
    // The email goes out whatever the member's preferences, including the
    // in-app switch createNotification() honours below: being drawn has a
    // deadline, and a juror nobody reaches cannot write the text.
    try {
      await enqueueJurorEmail({
        userId,
        idempotencyKey: `sortition_assigned:${bodyId}:${userId}`,
        writesText,
        responseHours,
        actionPath: actionUrl,
        subjectLine,
        communityName,
      });
    } catch (err: any) {
      console.warn(`[sortition] could not queue the juror email for user ${userId} (body ${bodyId}): ${err?.message}`);
    }
    await createNotification({
      userId,
      type: 'sortition_assigned',
      title: writesText ? 'Κληρωθήκατε να γράψετε ένα τελικό κείμενο' : 'Κληρωθήκατε σε κληρωτό σώμα',
      message: writesText
        ? `Κληρωθήκατε στο σώμα που γράφει το τελικό κείμενο μιας πρότασης. Έχετε ${responseHours} ώρες. Αν δεν υποβληθεί κείμενο, το συνθέτει αυτόματα η πλατφόρμα.`
        : `Κληρωθήκατε σε κληρωτό σώμα της κοινότητας. Έχετε ${responseHours} ώρες για να απαντήσετε.`,
      sortitionBodyId: bodyId,
      proposalId: proposalId || undefined,
      communityId,
      actionUrl,
    });
    notified++;
  }

  return notified;
}

// ─── Batch: Notify Community of Proposal Advancement ────────────────────────

export async function notifyProposalAdvanced(
  proposalId: number,
  communityId: number,
  newStatus: string,
  proposalTitle: string
): Promise<number> {
  if (newStatus === 'decided') {
    void import('./discord').then((d) => d.announceDecided(proposalId)).catch(() => {});
  }
  // Get all community members
  const members = await db.execute(sql`
    SELECT cm.user_id FROM community_members cm
    WHERE cm.community_id = ${communityId}
  `);

  const short = proposalTitle.length > 100 ? proposalTitle.slice(0, 97) + '…' : proposalTitle;
  // Member-facing stage announcements — only stages where members act or
  // learn an outcome get a tailored message.
  const stageMessage: Record<string, { title: string; message: string }> = {
    community_signal: {
      title: 'Σήμα κοινότητας — ψηφίστε τροπολογίες',
      message: `Ψηφίστε ⬆/⬇ στις τροπολογίες της πρότασης «${short}».`,
    },
    decided: {
      title: 'Η πρόταση ολοκληρώθηκε',
      message: `Η ψηφοφορία για την πρόταση «${short}» ολοκληρώθηκε — δείτε το αποτέλεσμα.`,
    },
  };
  const text = stageMessage[newStatus] ?? {
    title: 'Η πρόταση προχώρησε',
    message: `Η πρόταση «${short}» πέρασε σε νέο στάδιο.`,
  };

  let notified = 0;
  for (const member of members.rows) {
    const userId = member.user_id as number;
    await createNotification({
      userId,
      type: 'proposal_advanced',
      title: text.title,
      message: text.message,
      proposalId,
      communityId,
      actionUrl: `/proposals/${proposalId}`,
    });
    notified++;
  }

  return notified;
}

// ─── Batch: Notify Community of New Amendment ───────────────────────────────

export async function notifyNewAmendment(
  proposalId: number,
  communityId: number,
  amendmentAuthorId: number,
  proposalQuestion: string,
): Promise<number> {
  const members = await db.execute(sql`
    SELECT cm.user_id FROM community_members cm
    WHERE cm.community_id = ${communityId} AND cm.user_id <> ${amendmentAuthorId}
  `);
  let notified = 0;
  const short = proposalQuestion.length > 100
    ? proposalQuestion.slice(0, 97) + '…'
    : proposalQuestion;

  // One row per member per proposal per day, not one per amendment. A single
  // busy proposal used to emit a notification to every member for every
  // amendment — 409 of them in one morning here — which buries everything
  // else in the bell and trains people to ignore it.
  const counted = await db.execute(sql`
    SELECT count(*)::int AS n FROM proposal_amendments
    WHERE proposal_id = ${proposalId} AND created_at > NOW() - INTERVAL '24 hours'
  `);
  const n = Number((counted.rows[0] as any)?.n ?? 1);
  const title = n > 1
    ? `${n} νέες τροπολογίες σε πρόταση`
    : 'Νέα τροπολογία σε πρόταση';
  const actionUrl = `/proposals/${proposalId}`;

  for (const member of members.rows) {
    const userId = member.user_id as number;
    const existing = await db.execute(sql`
      SELECT id FROM sortition_notifications
      WHERE user_id = ${userId} AND type = 'amendment_ready'
        AND proposal_id = ${proposalId}
        AND created_at > NOW() - INTERVAL '24 hours'
      ORDER BY created_at DESC LIMIT 1
    `);

    if (existing.rows.length > 0) {
      // Roll the existing entry forward instead of stacking a new one.
      const id = Number((existing.rows[0] as any).id);
      await db.execute(sql`
        UPDATE sortition_notifications
        SET title = ${title}, message = ${short}, read = false, read_at = NULL,
            created_at = NOW()
        WHERE id = ${id}
      `);
      notificationBus.publish({
        userId,
        type: 'amendment_ready',
        title,
        message: short,
        sortitionBodyId: null,
        proposalId,
        communityId,
        actionUrl,
        createdAt: new Date().toISOString(),
      });
      notified++;
      continue;
    }

    await createNotification({
      userId,
      type: 'amendment_ready',
      title,
      message: short,
      proposalId,
      communityId,
      actionUrl,
    });
    notified++;
  }
  return notified;
}

// ─── Batch: Notify Vote Started ─────────────────────────────────────────────

/** Say what opened: an election or a poll is not "a proposal". */
function voteStartedText(title: string, kind?: string | null): { title: string; message: string } {
  switch (kind) {
    case 'election':
      return { title: 'Ξεκίνησε εκλογή', message: `Η εκλογή «${title}» είναι ανοιχτή — δώστε την ψήφο σας!` };
    case 'poll':
      return { title: 'Νέα δημοσκόπηση', message: `Η δημοσκόπηση «${title}» είναι ανοιχτή — πείτε τη γνώμη σας!` };
    case 'statute':
      return { title: 'Ξεκίνησε ψηφοφορία', message: `Η ψηφοφορία για το «${title}» είναι ανοιχτή — δώστε την ψήφο σας!` };
    default:
      return { title: 'Ξεκίνησε ψηφοφορία', message: `Η ψηφοφορία για την πρόταση «${title}» είναι ανοιχτή — δώστε την ψήφο σας!` };
  }
}

export async function notifyVoteStarted(
  proposalId: number,
  communityId: number,
  proposalTitle: string,
  kind?: string | null,
): Promise<number> {
  void import('./discord').then((d) => d.announceVoteStarted(proposalId)).catch(() => {});
  const members = await db.execute(sql`
    SELECT cm.user_id FROM community_members cm
    WHERE cm.community_id = ${communityId}
  `);

  let notified = 0;
  for (const member of members.rows) {
    const userId = member.user_id as number;
    await createNotification({
      userId,
      type: 'vote_started',
      ...voteStartedText(proposalTitle.length > 100 ? proposalTitle.slice(0, 97) + '…' : proposalTitle, kind),
      proposalId,
      communityId,
      actionUrl: `/proposals/${proposalId}`,
    });
    notified++;
  }

  return notified;
}

// ─── Deadline Reminder ──────────────────────────────────────────────────────

/**
 * True if this user already got this notification type for this subject.
 * The sweep runs on a timer, so without this every pass would re-notify —
 * one reminder per deadline, not one every ten minutes.
 */
async function alreadyReminded(
  userId: number,
  type: NotificationType,
  subject: { proposalId?: number; sortitionBodyId?: number },
): Promise<boolean> {
  const scope = subject.proposalId != null
    ? sql`proposal_id = ${subject.proposalId}`
    : sql`sortition_body_id = ${subject.sortitionBodyId}`;
  const existing = await db.execute(sql`
    SELECT 1 FROM sortition_notifications
    WHERE user_id = ${userId} AND type = ${type} AND ${scope}
      AND created_at > NOW() - INTERVAL '24 hours'
    LIMIT 1
  `);
  return existing.rows.length > 0;
}

/**
 * Remind proposal authors who still have amendments they have not judged.
 * An unjudged amendment is dropped by the merge, so silence here means the
 * vote opens on text the deliberation never touched — the failure is silent
 * unless we say something before the deadline.
 */
async function remindAuthorsOfPendingAmendments(): Promise<number> {
  const rows = await db.execute(sql`
    SELECT p.id, p.author_id, p.question, p.community_id, p.phase_deadline,
           count(a.id) AS pending
    FROM proposals p
    JOIN proposal_amendments a
      ON a.proposal_id = p.id
     AND a.parent_amendment_id IS NULL
     AND a.author_decision IS NULL
    WHERE p.status = 'community_signal'
      AND p.phase_deadline IS NOT NULL
      AND p.phase_deadline > NOW()
      AND p.phase_deadline < NOW() + INTERVAL '12 hours'
    GROUP BY p.id
  `);

  let reminded = 0;
  for (const row of rows.rows) {
    const proposalId = row.id as number;
    const authorId = row.author_id as number;
    if (await alreadyReminded(authorId, 'deliberation_reminder', { proposalId })) continue;
    const pending = Number(row.pending);
    await createNotification({
      userId: authorId,
      type: 'deliberation_reminder',
      title: 'Εκκρεμούν τροπολογίες στην πρότασή σας',
      message:
        `${pending} ${pending === 1 ? 'τροπολογία δεν έχει κριθεί' : 'τροπολογίες δεν έχουν κριθεί'}. `
        + 'Όσες δεν αποδεχτείτε δεν θα ενσωματωθούν στο τελικό κείμενο. '
        + 'Η συνδιαμόρφωση κλείνει σε λιγότερο από 12 ώρες.',
      proposalId,
      communityId: (row.community_id as number) || undefined,
      actionUrl: `/proposals/${proposalId}/amendments/review`,
    });
    reminded++;
  }
  return reminded;
}

export async function sendDeadlineReminders(): Promise<number> {
  const authorReminders = await remindAuthorsOfPendingAmendments();

  // Find sortition bodies that are active and approaching deadline
  const bodies = await db.execute(sql`
    SELECT sb.id, sb.response_hours, sb.selected_at, sb.proposal_id, sb.community_id, sb.purpose
    FROM sortition_bodies sb
    WHERE sb.status = 'active'
      AND sb.selected_at IS NOT NULL
      AND (sb.selected_at + (sb.response_hours || ' hours')::interval) > NOW()
      AND (sb.selected_at + (sb.response_hours || ' hours')::interval) < NOW() + INTERVAL '24 hours'
  `);

  let reminded = 0;
  for (const body of bodies.rows) {
    // Find members who haven't responded
    const unresponsive = await db.execute(sql`
      SELECT sm.user_id FROM sortition_members sm
      WHERE sm.body_id = ${body.id} AND sm.responded = FALSE
    `);

    for (const member of unresponsive.rows) {
      const userId = member.user_id as number;
      const bodyId = body.id as number;
      if (await alreadyReminded(userId, 'sortition_reminder', { sortitionBodyId: bodyId })) continue;
      const proposalId = (body.proposal_id as number) || null;
      const writesText = !!proposalId && body.purpose === 'text_synthesis';
      await createNotification({
        userId,
        type: 'sortition_reminder',
        title: 'Λήγει η προθεσμία του κληρωτού σώματος',
        message: writesText
          ? 'Απομένουν λιγότερες από 24 ώρες για να υποβληθεί το τελικό κείμενο. Αν δεν υποβληθεί, το συνθέτει αυτόματα η πλατφόρμα.'
          : 'Απομένουν λιγότερες από 24 ώρες για να απαντήσετε στο κληρωτό σώμα.',
        sortitionBodyId: bodyId,
        proposalId: proposalId ?? undefined,
        communityId: body.community_id as number,
        actionUrl: sortitionActionUrl(bodyId, proposalId, body.purpose),
      });
      reminded++;
    }
  }

  return reminded;
}

// ─── User Preferences ───────────────────────────────────────────────────────

interface NotificationPreferences {
  sortition_assigned: boolean;
  sortition_deadline: boolean;
  sortition_reminder: boolean;
  proposal_advanced: boolean;
  amendment_ready: boolean;
  vote_started: boolean;
  reminder_hours_before: number;
}

async function getUserPreferences(userId: number): Promise<NotificationPreferences | null> {
  const result = await db.execute(sql`
    SELECT * FROM notification_preferences WHERE user_id = ${userId}
  `);
  
  if (result.rows.length === 0) return null;
  
  const row = result.rows[0];
  return {
    sortition_assigned: row.sortition_assigned as boolean,
    sortition_deadline: row.sortition_deadline as boolean,
    sortition_reminder: row.sortition_reminder as boolean,
    proposal_advanced: row.proposal_advanced as boolean,
    amendment_ready: row.amendment_ready as boolean,
    vote_started: row.vote_started as boolean,
    reminder_hours_before: row.reminder_hours_before as number,
  };
}

function isNotificationEnabled(prefs: NotificationPreferences, type: NotificationType): boolean {
  const map: Partial<Record<NotificationType, keyof NotificationPreferences>> = {
    sortition_assigned: 'sortition_assigned',
    sortition_deadline: 'sortition_deadline',
    sortition_reminder: 'sortition_reminder',
    proposal_advanced: 'proposal_advanced',
    amendment_ready: 'amendment_ready',
    vote_started: 'vote_started',
  };
  const key = map[type];
  // New notification types (conference_*, sortition_room_opened) don't have
  // a dedicated preference yet — they're on by default. A future migration
  // can add columns and an opt-out UI.
  if (!key) return true;
  return prefs[key] as boolean;
}

export async function getOrCreatePreferences(userId: number): Promise<NotificationPreferences> {
  let prefs = await getUserPreferences(userId);
  if (!prefs) {
    await db.execute(sql`
      INSERT INTO notification_preferences (user_id) VALUES (${userId})
      ON CONFLICT (user_id) DO NOTHING
    `);
    prefs = await getUserPreferences(userId);
  }
  return prefs!;
}

export async function updatePreferences(
  userId: number,
  updates: Partial<NotificationPreferences>
): Promise<void> {
  // Only real booleans and a whole number of hours are used; every value is
  // a bound parameter, never part of the statement's text. (This used to
  // splice req.body into sql.raw — any signed-in member could run SQL.)
  const u: Record<string, unknown> = updates && typeof updates === 'object' ? updates : {};
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const h = u.reminder_hours_before;
  const hours = typeof h === 'number' && Number.isInteger(h) && h >= 1 && h <= 168 ? h : null;
  await db.execute(sql`
    UPDATE notification_preferences SET
      sortition_assigned    = COALESCE(${bool(u.sortition_assigned)}::boolean, sortition_assigned),
      sortition_deadline    = COALESCE(${bool(u.sortition_deadline)}::boolean, sortition_deadline),
      sortition_reminder    = COALESCE(${bool(u.sortition_reminder)}::boolean, sortition_reminder),
      proposal_advanced     = COALESCE(${bool(u.proposal_advanced)}::boolean, proposal_advanced),
      amendment_ready       = COALESCE(${bool(u.amendment_ready)}::boolean, amendment_ready),
      vote_started          = COALESCE(${bool(u.vote_started)}::boolean, vote_started),
      reminder_hours_before = COALESCE(${hours}::int, reminder_hours_before),
      updated_at = NOW()
    WHERE user_id = ${userId}
  `);
}
