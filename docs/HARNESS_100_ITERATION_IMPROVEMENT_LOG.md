# Harness 100 Iteration Improvement Log

Task: run 100 sequential GPT-5.5 subagent iterations to improve the harness for coordination, slicing, handoffs, contracts, and intelligence without removing core role capability.

Selected folder: `.`

Primary acceptance criteria:

- 100 iterations are recorded sequentially.
- Each iteration records analysis, improvement, changed files, validation, and risk.
- Harness capabilities are preserved.
- Final validation is recorded.

## Iterations

### 1. Task Packet Route Context

- Analysis: Task packets had scope and validation fields but did not require durable route context for the active role, parent role, current workflow stage, next role, next workflow stage, or expected handoff artifacts. That left agents dependent on prose or chat context for downstream routing.
- Improvement: Required explicit `agent`, `immediate_parent_agent`, `workflow_stage`, `next_role`, `next_workflow_stage`, and `expected_handoff_artifacts` in the task packet schema, and extended the harness validator to enforce those required fields.
- Changed files: `project/.opencode/schemas/task-packet.schema.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js` after the iteration series.
- Risk: Existing task packet examples or runtime packets missing the new route fields will need updating before schema validation; this is intended contract tightening and does not remove any role capability.

### 2. Handoff Contract Preflight

- Analysis: Even with route context, task packets could still leave the exact downstream handoff payload implicit. That makes it easier for an agent to discover the next role but fail late when constructing the required handoff.
- Improvement: Added required `handoff_contract` data to task packets with explicit `from_agent`, `to_agent`, workflow stages, atomic handoff tool, orchestrator action, team/scope/expectations, artifact paths, acceptance criteria, contracts, happy paths, edge cases, and reinitiation reason. The validator now checks the schema pins `cf_run_matrix_record_handoff_and_start` and `record_handoff`.
- Changed files: `project/.opencode/schemas/task-packet.schema.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js` after the iteration series.
- Risk: Existing task packet templates must include `handoff_contract`; the required fields match the existing chain-of-command handoff contract to avoid capability loss.

### 3. Cross-Field Route Consistency

- Analysis: A packet could satisfy route fields and `handoff_contract` fields independently while still routing to one role and constructing a handoff to another. That would create a late orchestration failure.
- Improvement: Added schema descriptions that define equality invariants between top-level route fields and `handoff_contract`: `agent == handoff_contract.from_agent`, `next_role == handoff_contract.to_agent`, `workflow_stage == handoff_contract.workflow_stage`, and `next_workflow_stage == handoff_contract.next_workflow_stage`. The harness validator now checks those invariants are documented in the schema.
- Changed files: `project/.opencode/schemas/task-packet.schema.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js` after the iteration series.
- Risk: Low. This adds enforceable validator coverage for the contract language; runtime packet instance equality validation may still need a future dedicated packet validator.

### 4. Shard Rollup Handoff Payload

- Analysis: Shard rollups required `handoff_payload` but left it as an unconstrained object. A parent could merge shard receipts and still fail late because the downstream handoff payload lacked required fields or used the wrong tool/action.
- Improvement: Strengthened `shard-rollup.schema.json` so `handoff_payload` requires the same atomic handoff fields used by task packets, including `cf_run_matrix_record_handoff_and_start` and `record_handoff`. Added validator checks for the required payload contract and equality documentation between rollup route fields and payload fields.
- Changed files: `project/.opencode/schemas/shard-rollup.schema.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js` after the iteration series.
- Risk: Existing loose shard rollups need updating; this prevents invalid downstream handoffs without reducing shard capability.

### 5. Executable Route Equality Fixtures

- Analysis: The route equality invariants were documented and schema-checked as descriptions, but no executable harness test proved that mismatched task packet or shard rollup route fields are rejected.
- Improvement: Added valid and invalid fixtures for task packets and shard rollups, plus validator functions for `agent/from_agent`, `next_role/to_agent`, `workflow_stage/workflow_stage`, and `next_workflow_stage/next_workflow_stage` equality. The invalid fixtures prove mismatches fail validation.
- Changed files: `project/.opencode/fixtures/valid-task-packet.json`, `project/.opencode/fixtures/invalid-task-packet-route-mismatch.json`, `project/.opencode/fixtures/valid-shard-rollup.json`, `project/.opencode/fixtures/invalid-shard-rollup-route-mismatch.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js`; fixture route equality checks are wired into the validator entry point.
- Risk: Low. This adds regression coverage for route consistency; fixtures must be kept aligned with future schema changes.

### 6. Shard Rollup Current Stage Consistency

- Analysis: Shard rollups had top-level `next_role` and `next_workflow_stage`, but the current `workflow_stage` only existed inside `handoff_payload`. That left the parent merge stage partially implicit.
- Improvement: Added required top-level `workflow_stage` to `shard-rollup.schema.json`, documented `workflow_stage == handoff_payload.workflow_stage`, updated fixtures, and extended executable equality validation to reject mismatches.
- Changed files: `project/.opencode/schemas/shard-rollup.schema.json`, `project/.opencode/fixtures/valid-shard-rollup.json`, `project/.opencode/fixtures/invalid-shard-rollup-route-mismatch.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js`.
- Risk: Existing rollups without top-level `workflow_stage` need migration; this improves stage traceability without reducing same-role shard capability.

### 7. Executable Route Legality Checks

- Analysis: Equality checks prove packet and payload fields agree, but a self-consistent route can still violate `chain-of-command.json` role handoffs or workflow stage transitions.
- Improvement: Added executable route legality checks against `project/.opencode/config/chain-of-command.json` for task packets and shard rollups, plus negative fixtures for illegal direct routes.
- Changed files: `project/.opencode/fixtures/invalid-task-packet-illegal-route.json`, `project/.opencode/fixtures/invalid-shard-rollup-illegal-route.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js`.
- Risk: Low. Existing packets that are internally consistent but graph-invalid will now fail validation, which is the intended coordination safeguard.

### 8. Bound Role And Stage Route Tuples

- Analysis: Independent checks for `allowed_handoffs` and `stage_transitions` can allow invalid cross-products when a role pair and stage pair are each legal but not legal together.
- Improvement: Added `route_contracts` to `project/.opencode/config/chain-of-command.json`, updated the schema and validator to require it, and added a negative fixture for a separately legal but combined-illegal tuple.
- Changed files: `project/.opencode/config/chain-of-command.json`, `project/.opencode/schemas/chain-of-command.schema.json`, `project/.opencode/fixtures/invalid-task-packet-illegal-route-tuple.json`, `tools/validate_opencode_harness.js`.
- Validation: Pending final `node tools/validate_opencode_harness.js`.
- Risk: Medium. The first tuple catalog covers the main strict loop and key feedback loops; specialist/release/runtime tuples may need careful expansion before runtime enforcement is tightened.

### Propagation Update

- User direction: Apply accepted recommended changes across all replicated harness locations: project, in-repo global mirror, and host-global OpenCode config.
- Applied: Copied updated `chain-of-command.json`, `task-packet.schema.json`, `shard-rollup.schema.json`, `chain-of-command.schema.json`, and route fixtures from `project/.opencode/` into `global/.config/opencode/` and `C:/Users/vinog/.config/opencode/`.
- Reason: Prevent project/global/host silos from drifting on route contracts, handoff packet requirements, shard rollup payload requirements, and executable fixture coverage.
- Validation correction: Initial validation caught `valid-task-packet.json` using `team_lld -> developer_ready_story`; corrected it to `principal_technical_review -> developer_ready_story` to match the strict workflow stage machine.
