-- Thematic groups (ομάδες) inside a community.
--
-- A group discusses; the community votes. A group topic reaches the whole
-- community as a proposal only after 50%+1 of the group's members (counted
-- when the endorsement opened) endorse it.

CREATE TABLE IF NOT EXISTS community_groups (
  id serial PRIMARY KEY,
  community_id integer NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text,
  emoji text,
  created_by integer NOT NULL REFERENCES users(id),
  archived_at timestamp,
  last_activity_at timestamp NOT NULL DEFAULT now(),
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS community_groups_community_idx ON community_groups (community_id, archived_at);
-- Two live groups with the same name in one community would be a trap.
CREATE UNIQUE INDEX IF NOT EXISTS community_groups_name_unique
  ON community_groups (community_id, lower(name)) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS community_group_members (
  id serial PRIMARY KEY,
  group_id integer NOT NULL REFERENCES community_groups(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'coordinator')),
  joined_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS community_group_member_unique ON community_group_members (group_id, user_id);
CREATE INDEX IF NOT EXISTS community_group_members_user_idx ON community_group_members (user_id);

-- Leaving a community, or being removed from it, also ends every group
-- membership there — whichever code path deleted the row.
CREATE OR REPLACE FUNCTION community_groups_drop_member() RETURNS trigger AS $$
BEGIN
  DELETE FROM community_group_members gm
   USING community_groups g
   WHERE gm.group_id = g.id AND g.community_id = OLD.community_id AND gm.user_id = OLD.user_id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS community_members_drop_groups ON community_members;
CREATE TRIGGER community_members_drop_groups AFTER DELETE ON community_members
  FOR EACH ROW EXECUTE FUNCTION community_groups_drop_member();

ALTER TABLE community_posts ADD COLUMN IF NOT EXISTS group_id integer
  REFERENCES community_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS community_posts_group_idx ON community_posts (group_id) WHERE parent_id IS NULL;

-- Where a member stands on a topic: a finer signal than up/down, shown as a
-- bar so a group sees its own opinion before anyone calls a vote.
CREATE TABLE IF NOT EXISTS community_post_stances (
  id serial PRIMARY KEY,
  post_id integer NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stance text NOT NULL CHECK (stance IN ('agree', 'disagree', 'unsure')),
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS community_post_stance_unique ON community_post_stances (post_id, user_id);

CREATE TABLE IF NOT EXISTS group_endorsements (
  id serial PRIMARY KEY,
  group_id integer NOT NULL REFERENCES community_groups(id) ON DELETE CASCADE,
  post_id integer NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
  opened_by integer NOT NULL REFERENCES users(id),
  opened_at timestamp NOT NULL DEFAULT now(),
  closes_at timestamp NOT NULL,
  -- Group members when the vote opened; the threshold is floor(n/2)+1 of these.
  eligible_count integer NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'passed', 'failed', 'withdrawn')),
  settled_at timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS group_endorsements_one_live
  ON group_endorsements (post_id) WHERE status IN ('open', 'passed');
CREATE INDEX IF NOT EXISTS group_endorsements_open_idx ON group_endorsements (closes_at) WHERE status = 'open';

-- One row per eligible voter, written when the vote opens: the snapshot is
-- the electorate, so joining the group afterwards cannot stack the vote.
CREATE TABLE IF NOT EXISTS group_endorsement_voters (
  id serial PRIMARY KEY,
  endorsement_id integer NOT NULL REFERENCES group_endorsements(id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  choice text CHECK (choice IN ('yes', 'no', 'abstain')),
  -- A minority opinion: only those who voted no may attach one.
  note text,
  voted_at timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS group_endorsement_voter_unique ON group_endorsement_voters (endorsement_id, user_id);

ALTER TABLE proposals ADD COLUMN IF NOT EXISTS origin_group_id integer
  REFERENCES community_groups(id) ON DELETE SET NULL;
ALTER TABLE proposals ADD COLUMN IF NOT EXISTS origin_endorsement_id integer
  REFERENCES group_endorsements(id) ON DELETE SET NULL;
