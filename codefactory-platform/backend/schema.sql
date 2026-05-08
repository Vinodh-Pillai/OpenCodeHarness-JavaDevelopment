create table if not exists runtime_outbox_events (
  event_id text primary key,
  run_id text,
  task_id text,
  event_type text not null,
  payload jsonb not null,
  write_mode text not null default 'async',
  status text not null default 'queued',
  created_at timestamptz not null default now(),
  persisted_at timestamptz
);

create table if not exists orchestration_events (
  event_id text primary key,
  run_id text not null,
  task_id text not null,
  actor_role text,
  from_role text,
  to_role text,
  from_status text,
  to_status text,
  decision text not null,
  reasons jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists task_claims (
  task_id text primary key,
  run_id text not null,
  agent_role text not null,
  session_id text,
  status text not null,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists edit_locks (
  lock_id text primary key,
  run_id text not null,
  task_id text not null,
  canonical_scope jsonb not null,
  agent_role text not null,
  session_id text,
  status text not null,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists evidence_receipts (
  receipt_id text primary key,
  run_id text not null,
  task_id text not null,
  receipt_type text not null,
  status text not null,
  evidence jsonb not null,
  configuration_sources jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
