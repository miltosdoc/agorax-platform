-- OAuth sign-in for the MCP endpoint (docs/MCP.md, "Connecting with OAuth").
-- Clients register themselves (RFC 7591); a sign-in ends in an ordinary
-- mcp_tokens row, marked with the client that obtained it.
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id text PRIMARY KEY,
  client_name text NOT NULL,
  redirect_uris jsonb NOT NULL,
  -- SHA-256 of the client secret; NULL for a public client (PKCE only).
  client_secret_hash text,
  created_at timestamp NOT NULL DEFAULT now()
);
ALTER TABLE mcp_tokens ADD COLUMN IF NOT EXISTS oauth_client_id text
  REFERENCES mcp_oauth_clients(client_id) ON DELETE SET NULL;
