-- Access tokens for the MCP endpoint (/mcp), through which an AI assistant
-- acts as the member who made the token. Only the SHA-256 of a token is
-- stored. See docs/MCP.md.
CREATE TABLE IF NOT EXISTS mcp_tokens (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  last_used_at timestamp,
  revoked_at timestamp
);
CREATE INDEX IF NOT EXISTS mcp_tokens_user_idx ON mcp_tokens (user_id);
