# Context Efficiency Rules

Learned from `JuliusBrussee/caveman`.

## Goal

Reduce token waste without losing technical substance. Brevity is allowed only when exact code, paths, commands, URLs, line numbers, config keys, environment variables, versions, dates, and security rationale are preserved.

## Preserve Exactly

- fenced code blocks
- inline code
- file paths
- shell commands
- URLs and markdown links
- API names, symbols, function names, config keys
- environment variables
- version numbers, dates, numeric values
- line numbers and diagnostics

## Compress Only Prose

For long memory, planning, review, or status artifacts:

- drop filler, pleasantries, hedging, and repeated restatements
- keep headings and list structure
- keep one example when examples repeat the same pattern
- do not alter code or command snippets
- do not compress secrets or `.env` files

## Receipt-Style Outputs

Implementation agents should end with a compact receipt:

```text
changed: path:line-range - short change
validated: command - pass/fail
risks: none | concise list
next: next bounded step | none
```

No-progress chatter is forbidden. During implementation, send only:

- blocker requiring user decision
- material discovery that changes scope or risk
- validation result
- final receipt

Do not narrate routine reads, obvious next steps, or generic plans once work has started.

Review agents should use findings-first output:

```text
path:line: severity: problem. fix.
totals: n bug, n risk, n question
```

## Safety

- Never rewrite or compress files without explicit edit scope.
- Create or preserve a backup before destructive prose compression.
- Reject compression of files larger than 500KB unless explicitly approved.
- Do not use shell interpolation for user-provided file paths.
