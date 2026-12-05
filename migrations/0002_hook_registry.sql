-- Hook registry: every initialized pool with a hook that inspect or a probe has seen, so consumers can
-- discover hooks and pool keys instead of bringing their own. Rows are on-chain facts, shared by all users.

CREATE TABLE hooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain TEXT NOT NULL,
  address TEXT NOT NULL,            -- checksummed
  code_hash TEXT,                   -- as of last_seen
  implementation TEXT,              -- EIP-1967 implementation as of last_seen
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  UNIQUE (chain, address)
);

CREATE TABLE hook_pools (
  chain TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  hook_id INTEGER NOT NULL REFERENCES hooks (id),
  currency0 TEXT NOT NULL,
  currency1 TEXT NOT NULL,
  fee INTEGER NOT NULL,
  tick_spacing INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (chain, pool_id)
);
CREATE INDEX hook_pools_hook ON hook_pools (hook_id, last_seen);

-- Backfill from probes already run (their pools were verified initialized before the probe started).
INSERT INTO hooks (chain, address, code_hash, implementation, first_seen, last_seen)
SELECT chain, json_extract(pool_key, '$.hooks'), hook_code_hash, hook_implementation, MIN(created_at), MAX(created_at)
FROM probe_requests
GROUP BY chain, json_extract(pool_key, '$.hooks');

INSERT INTO hook_pools (chain, pool_id, hook_id, currency0, currency1, fee, tick_spacing, first_seen, last_seen)
SELECT r.chain, r.pool_id,
       (SELECT h.id FROM hooks h WHERE h.chain = r.chain AND h.address = json_extract(r.pool_key, '$.hooks')),
       json_extract(r.pool_key, '$.currency0'), json_extract(r.pool_key, '$.currency1'),
       json_extract(r.pool_key, '$.fee'), json_extract(r.pool_key, '$.tickSpacing'),
       MIN(r.created_at), MAX(r.created_at)
FROM probe_requests r
GROUP BY r.chain, r.pool_id;
