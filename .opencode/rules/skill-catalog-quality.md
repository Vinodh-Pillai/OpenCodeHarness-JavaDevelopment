# Skill Catalog Quality Rules

Learned from `alirezarezvani/claude-skills`.

## Required Skill Structure

Every `SKILL.md` must include:

- YAML frontmatter
- H1 heading
- purpose
- can do
- cannot do
- required tools or required inputs
- required outputs
- stop conditions
- quality bar or validation method

## Skill Authoring Rules

- Start context-first: read existing domain/project context before asking questions.
- Keep workflow in `SKILL.md`; move large reference material to `references/` or docs.
- Define proactive triggers: what the skill should flag without being asked.
- Define output artifacts with exact format.
- Link related skills with when-to-use and when-not-to-use guidance.
- Keep paths testable and project-root-relative.

## Agent Catalog Rules

Every agent must include:

- YAML frontmatter
- one-line description
- permission block
- operating rules
- technical standard
- clear tool boundaries

## Validation

Run `node tools/validate_opencode_harness.js` after harness skill, tool, plugin, rule, or agent changes.
