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

-- Receiver-owned claim/start. Parent enqueue never sets started/running evidence.
-- Atomic PostgreSQL implementation pattern:
-- update tasks
-- set status = 'running', claim_id = $claim_id, worker_id = $worker_id,
--     session_id = $session_id, attempt = attempt + 1,
--     lease_expires_at = $lease_expires_at, heartbeat_at = now(), started_at = now()
-- where task_id = $task_id and role = $role and status in ('ready', 'retrying')
-- returning *;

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

create table if not exists runs (
  run_id text primary key,
  selected_folder text not null,
  root_task_id text,
  iteration integer not null default 1,
  visioner_task_id text,
  previous_run_id text,
  status text not null default 'active',
  created_at timestamptz not null default now(),
  resumed_at timestamptz,
  metadata jsonb not null default '{}'::jsonb
);

alter table runs alter column selected_folder drop default;
alter table runs add column if not exists root_task_id text;
alter table runs add column if not exists iteration integer not null default 1;
alter table runs add column if not exists visioner_task_id text;
alter table runs add column if not exists previous_run_id text;
alter table runs add column if not exists completed_at timestamptz;
alter table runs add column if not exists archived_at timestamptz;
alter table runs add column if not exists outcome text;
create index if not exists idx_runs_visioner_iteration on runs(visioner_task_id, iteration);

create table if not exists run_archives (
  archive_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  outcome text not null,
  selected_folder text not null,
  archived_paths jsonb not null default '[]'::jsonb,
  summary text not null default '',
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists idx_run_archives_run_id on run_archives(run_id);
create index if not exists idx_runs_status_outcome on runs(status, outcome);

create table if not exists tasks (
  task_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  parent_task_id text,
  role text not null,
  selected_folder text not null,
  status text not null default 'ready',
  workflow_stage text,
  next_workflow_stage text,
  read_scope jsonb not null default '[]'::jsonb,
  edit_scope jsonb not null default '[]'::jsonb,
  execute_scope jsonb not null default '[]'::jsonb,
  required_action text not null default '',
  acceptance_criteria jsonb not null default '[]'::jsonb,
  attempt integer not null default 0,
  max_retries integer not null default 10,
  claim_id text,
  worker_id text,
  session_id text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  started_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

alter table tasks add column if not exists visioner_task_id text;
alter table tasks add column if not exists iteration integer not null default 1;
alter table tasks add column if not exists spawn_required boolean not null default true;
alter table tasks add column if not exists spawned_at timestamptz;

create index if not exists idx_tasks_role_status on tasks(role, status);
create index if not exists idx_tasks_run_status on tasks(run_id, status);
create index if not exists idx_tasks_lease on tasks(lease_expires_at) where status in ('claimed', 'running');
create index if not exists idx_tasks_visioner_iteration on tasks(visioner_task_id, iteration);
create index if not exists idx_tasks_ready_spawn_order on tasks(status, spawn_required, created_at) where status in ('ready', 'retrying') and spawn_required = true;

create table if not exists handoffs (
  handoff_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  from_agent text not null,
  to_agent text not null,
  lifecycle_status text not null default 'pending',
  workflow_stage text not null,
  next_workflow_stage text not null,
  payload jsonb not null,
  spawn_required boolean not null default true,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz
);

alter table handoffs add column if not exists visioner_task_id text;
alter table handoffs add column if not exists iteration integer not null default 1;
alter table handoffs add column if not exists spawn_required boolean not null default true;

create table if not exists task_attempts (
  attempt_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  attempt integer not null,
  claim_id text not null,
  worker_id text,
  session_id text,
  status text not null default 'claimed',
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz,
  finished_at timestamptz,
  last_progress_at timestamptz,
  files_touched jsonb not null default '[]'::jsonb,
  commands_run jsonb not null default '[]'::jsonb,
  bounded_logs text,
  recommended_strategy text,
  artifacts jsonb not null default '[]'::jsonb,
  previous_attempt_id text,
  visioner_task_id text,
  iteration integer not null default 1
);

alter table task_attempts add column if not exists previous_attempt_id text;
alter table task_attempts add column if not exists visioner_task_id text;
alter table task_attempts add column if not exists iteration integer not null default 1;
create index if not exists idx_task_attempts_visioner_iteration on task_attempts(visioner_task_id, iteration);

create unique index if not exists idx_task_attempts_task_attempt on task_attempts(task_id, attempt);
create index if not exists idx_task_attempts_task_claim on task_attempts(task_id, claim_id);

create table if not exists task_events (
  event_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists task_artifacts (
  artifact_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  attempt integer,
  artifact_type text not null,
  path text not null,
  summary text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists task_failures (
  failure_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  attempt integer not null,
  failure_class text not null,
  summary text not null,
  last_heartbeat_at timestamptz,
  last_progress_at timestamptz,
  files_touched jsonb not null default '[]'::jsonb,
  commands_run jsonb not null default '[]'::jsonb,
  bounded_logs text,
  recommended_strategy text not null default '',
  artifacts jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_task_failures_class_created on task_failures(failure_class, created_at desc);

create table if not exists task_locks (
  lock_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  agent_role text not null,
  session_id text,
  worker_id text,
  claim_id text,
  selected_folder text not null,
  canonical_scope jsonb not null default '[]'::jsonb,
  status text not null default 'active',
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  recovery_owner text,
  created_at timestamptz not null default now()
);

create unique index if not exists idx_task_locks_active_task on task_locks(task_id) where status = 'active';
create index if not exists idx_task_locks_active_run on task_locks(run_id, status, lease_expires_at) where status = 'active';

create table if not exists verification_cohorts (
  cohort_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  source_task_id text not null references tasks(task_id) on delete cascade,
  status text not null default 'pending',
  required_verifiers jsonb not null default '[]'::jsonb,
  optional_verifiers jsonb not null default '[]'::jsonb,
  conditional_verifiers jsonb not null default '[]'::jsonb,
  fanin_policy text not null default 'all_required_pass_optional_high_severity_blocks',
  fanout_task_ids jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

alter table verification_cohorts add column if not exists fanout_task_ids jsonb not null default '[]'::jsonb;

create table if not exists verifier_receipts (
  receipt_id text primary key,
  cohort_id text not null references verification_cohorts(cohort_id) on delete cascade,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text not null references tasks(task_id) on delete cascade,
  role text not null,
  verdict text not null,
  evidence jsonb not null default '[]'::jsonb,
  findings jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists verification_fanin_receipts (
  fanin_id text primary key,
  cohort_id text not null references verification_cohorts(cohort_id) on delete cascade,
  run_id text not null references runs(run_id) on delete cascade,
  source_task_id text not null references tasks(task_id) on delete cascade,
  verdict text not null,
  verifier_receipts jsonb not null default '[]'::jsonb,
  blocking_findings jsonb not null default '[]'::jsonb,
  merged_fix_packet text,
  closure_recommendation text,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists pii_status_index (
  run_id text not null references runs(run_id) on delete cascade,
  pii_id text not null,
  cohort_id text not null default 'single',
  status text not null default 'provisional',
  activation_state text not null default 'waiting_on_activation_gate',
  dependency_state text not null default 'unknown',
  active_task_count integer not null default 0,
  blocked_task_count integer not null default 0,
  done_task_count integer not null default 0,
  activation_gate_artifact text,
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  primary key (run_id, pii_id, cohort_id)
);

create index if not exists idx_verification_cohorts_run_status on verification_cohorts(run_id, status);
create index if not exists idx_verifier_receipts_cohort_role on verifier_receipts(cohort_id, role);
create unique index if not exists idx_verifier_receipts_one_effective_role on verifier_receipts(cohort_id, role);
create index if not exists idx_pii_status_index_run_status on pii_status_index(run_id, status, activation_state);

create table if not exists parent_return_locks (
  lock_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  parent_task_id text not null,
  child_task_id text not null,
  role text not null,
  workflow_stage text not null,
  artifact_path text not null,
  owner_worker_id text,
  owner_session_id text,
  status text not null default 'active',
  lease_expires_at timestamptz,
  heartbeat_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table parent_return_locks add column if not exists updated_at timestamptz not null default now();

create unique index if not exists idx_parent_return_active_scope on parent_return_locks(parent_task_id, workflow_stage, artifact_path) where status = 'active';

-- Scheduler wakeups use PostgreSQL LISTEN/NOTIFY channel codefactory_scheduler_wakeup.
-- Notifications are hints only; polling remains the authoritative fallback.

create table if not exists worker_processes (
  worker_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text,
  role text not null,
  selected_folder text not null,
  pid integer,
  command jsonb not null default '[]'::jsonb,
  status text not null default 'starting',
  started_at timestamptz not null default now(),
  heartbeat_at timestamptz,
  stopped_at timestamptz,
  exit_code integer,
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists idx_worker_processes_active_role on worker_processes(role, status) where status in ('supervisor_spawned', 'running');
create index if not exists idx_worker_processes_active_task on worker_processes(task_id, status) where status in ('supervisor_spawned', 'running');
create index if not exists idx_handoffs_task_lifecycle on handoffs(task_id, lifecycle_status);

create table if not exists scheduler_state (
  scheduler_id text primary key,
  run_id text,
  status text not null default 'starting',
  last_poll_at timestamptz,
  heartbeat_at timestamptz,
  global_concurrency integer not null default 4,
  role_concurrency jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists delivery_dags (
  dag_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  pii_id text,
  status text not null default 'planned',
  selected_folder text not null,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists dag_nodes (
  node_id text primary key,
  dag_id text not null references delivery_dags(dag_id) on delete cascade,
  run_id text not null references runs(run_id) on delete cascade,
  task_id text,
  work_unit_id text,
  role text not null,
  status text not null default 'planned',
  dependency_state text not null default 'waiting_on_activation_gate',
  read_scope jsonb not null default '[]'::jsonb,
  edit_scope jsonb not null default '[]'::jsonb,
  execute_scope jsonb not null default '[]'::jsonb,
  acceptance_criteria jsonb not null default '[]'::jsonb,
  context_packet_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists dag_edges (
  edge_id text primary key,
  dag_id text not null references delivery_dags(dag_id) on delete cascade,
  run_id text not null references runs(run_id) on delete cascade,
  from_node_id text not null references dag_nodes(node_id) on delete cascade,
  to_node_id text not null references dag_nodes(node_id) on delete cascade,
  edge_type text not null default 'blocks',
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists active_cohorts (
  cohort_id text primary key,
  dag_id text not null references delivery_dags(dag_id) on delete cascade,
  run_id text not null references runs(run_id) on delete cascade,
  status text not null default 'active',
  node_ids jsonb not null default '[]'::jsonb,
  max_parallel integer not null default 1,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

alter table active_cohorts add column if not exists updated_at timestamptz not null default now();

create table if not exists work_units (
  work_unit_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  dag_id text references delivery_dags(dag_id) on delete cascade,
  node_id text,
  task_id text,
  role text not null,
  status text not null default 'planned',
  selected_folder text not null,
  required_action text not null default '',
  read_scope jsonb not null default '[]'::jsonb,
  edit_scope jsonb not null default '[]'::jsonb,
  execute_scope jsonb not null default '[]'::jsonb,
  acceptance_criteria jsonb not null default '[]'::jsonb,
  context_packet_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists context_packets (
  context_packet_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  dag_id text references delivery_dags(dag_id) on delete cascade,
  work_unit_id text,
  task_id text,
  packet_type text not null default 'work_unit_context',
  payload jsonb not null default '{}'::jsonb,
  artifact_paths jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists swarm_rollups (
  rollup_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  dag_id text references delivery_dags(dag_id) on delete cascade,
  cohort_id text,
  verdict text not null default 'pending',
  node_receipts jsonb not null default '[]'::jsonb,
  blockers jsonb not null default '[]'::jsonb,
  merged_output jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists merged_defect_packets (
  packet_id text primary key,
  run_id text not null references runs(run_id) on delete cascade,
  dag_id text references delivery_dags(dag_id) on delete cascade,
  source_rollup_id text,
  status text not null default 'open',
  defects jsonb not null default '[]'::jsonb,
  target_role text,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists idx_delivery_dags_run_status on delivery_dags(run_id, status);
create index if not exists idx_dag_nodes_dag_status on dag_nodes(dag_id, status, dependency_state);
create index if not exists idx_dag_edges_to_node on dag_edges(dag_id, to_node_id);
create index if not exists idx_active_cohorts_run_status on active_cohorts(run_id, status);
create index if not exists idx_work_units_run_status on work_units(run_id, status);
create index if not exists idx_work_units_task_id on work_units(task_id);
create index if not exists idx_work_units_node_status on work_units(node_id, status);
create index if not exists idx_dag_nodes_task_id on dag_nodes(task_id);
create index if not exists idx_dag_nodes_work_unit_id on dag_nodes(work_unit_id);
create index if not exists idx_context_packets_run on context_packets(run_id, created_at desc);
create index if not exists idx_swarm_rollups_run on swarm_rollups(run_id, created_at desc);
create index if not exists idx_merged_defect_packets_run_status on merged_defect_packets(run_id, status);
