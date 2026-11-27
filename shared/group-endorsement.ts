/**
 * When a thematic group sends a topic to its community.
 *
 * The group discusses; the community votes. A group topic goes up as a
 * proposal only once an absolute majority of the group endorses it: 50%+1 of
 * the members the group had when the endorsement opened. Abstaining and not
 * voting count the same — neither is a yes — which is what makes it a
 * majority of members and not of votes cast.
 *
 * The electorate is frozen at opening, so joining the group the day before
 * cannot stack the outcome.
 */

export const ENDORSEMENT_DAYS = 7;
export const ENDORSEMENT_CHOICES = ['yes', 'no', 'abstain'] as const;
export type EndorsementChoice = typeof ENDORSEMENT_CHOICES[number];
export type EndorsementStatus = 'open' | 'passed' | 'failed' | 'withdrawn';

export const TOPIC_STANCES = ['agree', 'disagree', 'unsure'] as const;
export type TopicStance = typeof TOPIC_STANCES[number];

/** A minority opinion stays short enough to sit beside the ballot. */
export const MINORITY_NOTE_MAX = 1000;

export function isEndorsementChoice(value: unknown): value is EndorsementChoice {
  return typeof value === 'string' && (ENDORSEMENT_CHOICES as readonly string[]).includes(value);
}

export function isTopicStance(value: unknown): value is TopicStance {
  return typeof value === 'string' && (TOPIC_STANCES as readonly string[]).includes(value);
}

/** Yes votes needed: more than half of the eligible members. */
export function endorsementThreshold(eligible: number): number {
  return Math.floor(Math.max(0, eligible) / 2) + 1;
}

export interface EndorsementTally {
  eligible: number;
  yes: number;
  no: number;
  abstain: number;
}

/**
 * The outcome as far as it is known. A vote can change while the
 * endorsement is open, so only a pass settles early — the moment the yes
 * votes reach the threshold. Anything short of that fails at the deadline.
 */
export function endorsementOutcome(tally: EndorsementTally, expired: boolean): 'open' | 'passed' | 'failed' {
  if (tally.yes >= endorsementThreshold(tally.eligible)) return 'passed';
  return expired ? 'failed' : 'open';
}
