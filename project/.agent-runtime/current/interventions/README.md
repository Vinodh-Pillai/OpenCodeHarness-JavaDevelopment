# Interventions

This folder stores user direction changes recorded by Interactive Agent.

Each intervention should follow `project/.opencode/schemas/intervention.schema.json` and include:

- intervention id
- project name
- run id
- affected tasks
- user instruction
- enforcement rule
- creator role
- creation time
- status
- artifacts or notifications

Interactive Agent should stop only the affected task branch when the new instruction invalidates scope, acceptance criteria, security posture, or architecture decisions. Unrelated work should continue.

If PostgreSQL is not configured, intervention records remain file-backed here and can be pushed to PostgreSQL later.
