# /sessions Command

Lists and manages session history.

## Usage

```
/sessions [page]
```

## What It Does

- Lists all sessions in current project
- Shows session metadata: start time, duration, status
- Shows associated tasks and their outcomes
- Provides session summary and findings

## Output Format

```
Session History (Page 1 of 10):

Session 1:
  ID: sess-abc-123
  Started: 2026-05-07 14:30:00
  Duration: 45m
  Tasks: 8 completed, 2 blocked
  Status: complete

Session 2:
  ID: sess-def-456
  Started: 2026-05-06 09:15:00
  Duration: 32m
  Tasks: 5 completed, 1 failed
  Status: complete

[...]
```

## Quality Gates

- Sessions older than 30 days are archived
- Session summaries are persisted to disk
- Metrics are aggregated for team reporting

## Quick Link

See also: `/compact`, `/checkpoint`
'