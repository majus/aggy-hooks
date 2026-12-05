-- Aggy Hooks initial schema. Times are unix seconds. uint256 amounts are TEXT (decimal).

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  credits INTEGER NOT NULL CHECK (credits >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  token_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id),
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'charge', 'refund', 'adjustment')),
  credits INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  probe_request_id TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX ledger_user ON ledger (user_id, id);

CREATE TABLE otp_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX otp_email_created ON otp_codes (email, created_at);

CREATE TABLE refresh_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id),
  family_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  rotated_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX refresh_family ON refresh_tokens (family_id);
CREATE INDEX refresh_user ON refresh_tokens (user_id);

CREATE TABLE api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL UNIQUE REFERENCES users (id),
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE probe_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users (id),
  idempotency_key TEXT,
  request_hash TEXT NOT NULL,
  chain TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  pool_key TEXT NOT NULL,           -- JSON of the pool key as requested
  zero_for_one INTEGER NOT NULL,
  hook_data TEXT NOT NULL,
  hook_code_hash TEXT,
  hook_implementation TEXT,
  can_change_output INTEGER NOT NULL,
  can_affect_swap INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed')),
  error_code TEXT,                  -- set when the request produced no result (refunded in full)
  credits_reserved INTEGER NOT NULL,
  credits_charged INTEGER,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE UNIQUE INDEX probe_requests_idem ON probe_requests (user_id, idempotency_key);
CREATE INDEX probe_requests_user ON probe_requests (user_id, created_at);

CREATE TABLE probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  probe_request_id TEXT NOT NULL REFERENCES probe_requests (id),
  position INTEGER NOT NULL,
  chain TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  probe_size TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'settled', 'reverted', 'quote_failed', 'not_run')),
  probe_tx_hash TEXT,
  block INTEGER,
  quoted_out TEXT,
  realized_in TEXT,
  realized_out TEXT,
  deviation_bps INTEGER,
  verdict TEXT,
  swap_gas_used INTEGER,
  revert_reason TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (probe_request_id, position)
);
CREATE INDEX probes_pool ON probes (chain, pool_id, id);
