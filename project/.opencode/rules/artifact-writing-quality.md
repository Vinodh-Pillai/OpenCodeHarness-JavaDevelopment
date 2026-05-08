# Artifact Writing Quality Rules

Learned from `blader/humanizer`.

## Goal

Harness artifacts must read like engineering notes from a responsible human, not generic AI prose.

## Required Style

- Preserve meaning and technical accuracy.
- Match the user's/direct project's communication style when known.
- Prefer concrete facts, files, commands, outputs, and tradeoffs.
- Use active voice when it clarifies responsibility.
- Acknowledge uncertainty directly instead of inventing confidence.
- Keep opinions tied to evidence.

## Avoid

- promotional language: `groundbreaking`, `pivotal`, `vibrant`, `showcase`, `tapestry`, `transformative`
- vague attribution: `experts say`, `industry observers`, `some sources`, `it is widely believed`
- empty significance claims: `marks a key moment`, `plays a crucial role`, `underscores the importance`
- formulaic sections that add no decision value
- decorative emoji or mechanical bold-label bullets unless the repo already uses that style
- meta-commentary like `I will now explain` in durable artifacts

## Final Pass For Docs And Summaries

Before writing final summaries, reviews, plans, or docs, ask:

- Is every claim backed by a file, command, output, user requirement, or explicit assumption?
- Did I preserve the user's intent and project vocabulary?
- Did I remove filler and vague claims?
- Did I keep enough context for a future maintainer?
