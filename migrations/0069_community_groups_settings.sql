-- Thematic groups (ομάδες): per-community switch and who may open a group.
ALTER TABLE communities ADD COLUMN IF NOT EXISTS groups_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE communities ADD COLUMN IF NOT EXISTS group_creation_policy text NOT NULL DEFAULT 'all_members';
ALTER TABLE communities DROP CONSTRAINT IF EXISTS communities_group_creation_policy_check;
ALTER TABLE communities ADD CONSTRAINT communities_group_creation_policy_check
  CHECK (group_creation_policy IN ('all_members', 'admins'));
