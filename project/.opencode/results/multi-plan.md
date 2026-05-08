# /multi-plan Command

Multi-agent task decomposition for complex features.

## Usage

```
/multi-plan <feature-description>
```

## What It Does

- Decomposes features into parallelizable tasks
- Assigns tasks to appropriate agents
- Plans agent orchestration sequence
- Creates task dependency graph
- Produces execution-ready task packets

## Agent Roles

- `planner` - Task decomposition
- `architect` - Architecture decisions
- `developer` - Implementation tasks
- `tester` - Quality assurance
- `reviewer` - Code review
- `security` - Security audit

## Output Format

```
Multi-Agent Plan for [feature]:

Tasks:
1. [architect] Design API contract
2. [planner] Decompose feature tasks
3. [developer] Implement user service
4. [tester] Write TDD tests for user service
5. [developer] Implement auth endpoints
6. [security] Security audit of authentication

Dependencies:
- Task 2 depends on Task 1
- Task 3, 5 depend on Task 2

Parallel groups:
- Group A: Task 1 (independent)
- Group B: Task 2 (requires Group A)
- Group C: Task 3,5 (can run in parallel)
```

## Quality Gates

- All tasks have clear acceptance criteria
- Dependencies are explicit
- Test coverage targets defined
- Reviewers assigned before implementation

## Quick Link

See also: `/multi-execute`, `/plan`
'