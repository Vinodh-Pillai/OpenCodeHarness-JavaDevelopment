# CodeFactory Architecture Rules

All technical agents must prefer:
- Backend and UI as separate projects or clearly isolated modules.
- Backend services with explicit API contracts.
- Async communication where runtime coordination requires durability.
- PostgreSQL for runtime state and task history.
- Files only for artifacts, local handoff, and human inspection.
- Docker-first validation.
- Kubernetes deployment only through release/deployment tool gates.

For harness enhancement tasks, application code is out of scope. Improve only OpenCode instructions, skills, tools, permissions, agent definitions, runtime artifacts, docs, and validation harnesses unless the user explicitly asks for an application implementation task.

Requirement documents must be handled slice-first:
- Extract product brief and acceptance criteria before implementation.
- Create vertical slices that can be validated independently.
- Assign each slice explicit read/edit/execute scope.
- Add validation and review nodes for every implementation node.
- Keep Product Owner, Planner, Architect, Worker, Tester, Reviewer, and Leader Decision responsibilities separate.
