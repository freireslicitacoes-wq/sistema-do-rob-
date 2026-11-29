BEGIN;

CREATE TABLE IF NOT EXISTS tiktok_oauth_states (
  state_hash CHAR(64) PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  requested_scopes TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tiktok_oauth_states_expiry_idx ON tiktok_oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS tiktok_accounts (
  open_id TEXT PRIMARY KEY,
  encrypted_tokens TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  token_auth_tag TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '',
  access_expires_at TIMESTAMPTZ NOT NULL,
  refresh_expires_at TIMESTAMPTZ NOT NULL,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
