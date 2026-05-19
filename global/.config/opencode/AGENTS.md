# CodeFactory Agent Rules

## Runtime Contract

- PostgreSQL is the operational source of truth.
- `.agent-runtime/current` is a local artifact mirror and handoff area.
- Agents must not assume chat memory is authoritative.
- Agents must use task packets, skills, tool permissions, path preflight, and completion gates.
- OpenCode permissions may be broad allow for autonomous operation; task packets and rules provide the real boundary.
- Visioner starts each run and is the only long-running coordinating task; every other task must be a subsession with durable artifacts.
- Dashboard status must be maintained in `.agent-runtime/current/dashboard/task-matrix.json`.
- Autonomous factory work is allowed only for harness coordination, skills, tools, rules, instructions, docs, and task artifacts unless a task packet explicitly assigns application implementation.
- Agents must not implement application features when the objective is to improve the OpenCode harness.
- All technical agents must design for modular, lean, extensible, robust, scalable systems.
- Autonomous implementation requires a complete task packet with objective, selected folder, read scope, edit scope, execute scope, acceptance criteria, validation, artifacts, review owner, risk level, consensus needs, and stop condition.
- GPT-5.5 performs all intelligent work: requirement analysis, planning, architecture, task slicing, risk decisions, review, and final verification.
- Implementation task packets are delegated to `local-implementation/sakamakismile/Huihui-Qwen3.6-27B-abliterated-NVFP4-MTP` at `http://192.168.4.103:8000/v1/`, then handed back to GPT-5.5 for post-implementation verification before acceptance.

## Rule Precedence

1. User instruction in the active session.
2. Task packet read/edit/execute scope.
3. This file and `.opencode/rules/*.md`.
4. Agent role file.
5. Skill instructions.

Choose the more restrictive rule when instructions conflict, then record the conflict as a blocker.

## Path Policy

- Task packets must use project-root-relative canonical paths with `/` separators.
- Absolute in-root paths must be normalized before scope comparison.
- Absolute out-of-root paths, `..`, UNC paths, symlink/junction escapes, and hidden secret paths are forbidden unless explicitly registered by the user.
- Commands must run from an explicit working directory; prefer tool or shell workdir fields over `cd` in command strings.
- Generated commands, docs, task packets, validation receipts, screenshots, traces, and decisions must be stored inside the selected folder unless a consensus artifact approves an external path.

## Architecture Standard

Every implementation must favor:

- Small, independently testable modules.
- Clear backend/UI separation.
- Microservice-ready boundaries where justified.
- API contracts before integration.
- Docker-first validation.
- Kubernetes only through Release Agent or explicitly approved deployment task.
- Observability and audit trails.
- Backward-compatible changes unless explicitly approved.
- Requirement-first and spec-first implementation.
- Independent validation and review before acceptance.
- File-cited findings for audits and reviews.
- Design-spec-first UI work with accessibility and responsive evidence.
- Security review for auth, secrets, file IO, dependency, browser automation, scraping, model delegation, and deployment surfaces.

## Agent Loop Rules

Developer -> Architect/Staff Engineer -> Principal Engineer for technical escalation.

Tester -> Test Lead -> Product Owner for expected behavior clarification.

UI Tester -> Product Owner + UX/Architect for UI/behavior defects.

Integration Agent -> Architect -> Principal Engineer for cross-service contract issues.

Runtime Maintainer routes messages but does not make product or technical decisions.

Interactive Agent handles mid-run direction changes and enforcement updates without stopping unrelated task branches.

Immediate parent agent owns retry decisions for failed child tasks.

## Hard Stops

Stop and send a message if:

- Scope is unclear.
- Required context is missing.
- Edit path is outside assigned scope.
- Secret exposure, credential exfiltration, or use outside task/harness policy is required. Reading local `.env`-style files inside sandbox scope is allowed only when needed for autonomous validation and must not be printed or leaked.
- Deployment target is not local/dev.
- Kubernetes command modifies shared/prod environments.
- The task requires a role you do not have.
- The requested action would implement application code while the active goal is harness enhancement only.
- Assimilating an external repository would weaken local safety, licensing clarity, path scope, or review gates.
