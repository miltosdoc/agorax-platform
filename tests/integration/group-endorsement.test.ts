import { describe, expect, it } from 'vitest';
import { endorsementOutcome, endorsementThreshold } from '../../shared/group-endorsement';

describe('group endorsement — 50%+1 of the group members', () => {
  it('needs more than half of the eligible members', () => {
    expect(endorsementThreshold(1)).toBe(1);
    expect(endorsementThreshold(2)).toBe(2);
    expect(endorsementThreshold(3)).toBe(2);
    expect(endorsementThreshold(4)).toBe(3);
    expect(endorsementThreshold(25)).toBe(13);
    expect(endorsementThreshold(26)).toBe(14);
  });

  it('passes as soon as the yes votes reach the threshold, before the deadline', () => {
    expect(endorsementOutcome({ eligible: 10, yes: 6, no: 0, abstain: 0 }, false)).toBe('passed');
  });

  it('counts absent and abstaining members as not yes', () => {
    // 5 of 10 is half, not a majority, however few voted no.
    expect(endorsementOutcome({ eligible: 10, yes: 5, no: 0, abstain: 3 }, true)).toBe('failed');
  });

  it('stays open short of the threshold until the deadline', () => {
    expect(endorsementOutcome({ eligible: 10, yes: 2, no: 7, abstain: 0 }, false)).toBe('open');
    expect(endorsementOutcome({ eligible: 10, yes: 2, no: 7, abstain: 0 }, true)).toBe('failed');
  });
});
