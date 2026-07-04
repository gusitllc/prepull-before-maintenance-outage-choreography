-- schema.sql — illustrative persistence for the choreography's control state.
-- Clean-room; no proprietary schema. Demonstrates the TTL-invariant coupling
-- between the maintenance lock and the rollout window as durable data.

-- One row per deploy attempt: the derived window is stored, not re-guessed.
CREATE TABLE deploy_attempt (
  id                  BIGSERIAL PRIMARY KEY,
  image_ref           TEXT        NOT NULL,
  rollout_timeout_sec INTEGER     NOT NULL CHECK (rollout_timeout_sec > 0),
  build_margin_sec    INTEGER     NOT NULL DEFAULT 0,
  safety_margin_sec   INTEGER     NOT NULL DEFAULT 0,
  -- The derived maintenance TTL. The CHECK encodes the consistency invariant:
  -- the lock lifetime MUST outlast the rollout window plus its margins, so a
  -- watchdog can never expose a half-rolled pod.
  maint_ttl_sec       INTEGER     NOT NULL,
  CONSTRAINT ttl_outlasts_rollout
    CHECK (maint_ttl_sec >= rollout_timeout_sec + build_margin_sec + safety_margin_sec),
  prepull_ok          BOOLEAN,
  outcome             TEXT        NOT NULL DEFAULT 'started'
                      CHECK (outcome IN ('started','rollout-ok','rolled-back',
                                         'failed-no-rollback','timeout-no-failure')),
  outage_window_sec   INTEGER,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The edge maintenance lock the watchdog honours. expires_at is derived from
-- the attempt's maint_ttl_sec; the watchdog releases the edge only at/after it.
CREATE TABLE maintenance_lock (
  id          BIGSERIAL PRIMARY KEY,
  attempt_id  BIGINT      NOT NULL REFERENCES deploy_attempt(id),
  engaged_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  CONSTRAINT lock_ttl_positive CHECK (expires_at > engaged_at)
);

-- Per-node image-present observations captured from the barrier DaemonSet.
CREATE TABLE prepull_node_state (
  attempt_id  BIGINT      NOT NULL REFERENCES deploy_attempt(id),
  node_name   TEXT        NOT NULL,
  image_ref   TEXT        NOT NULL,
  ready       BOOLEAN     NOT NULL DEFAULT false,  -- pod Ready == image present
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (attempt_id, node_name)
);

CREATE INDEX idx_lock_active ON maintenance_lock(expires_at) WHERE released_at IS NULL;
