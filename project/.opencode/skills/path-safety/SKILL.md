---
description: Normalize paths and prevent relative, absolute, traversal, and sandbox escape conflicts.
---

# path-safety

## Purpose

Ensure every read, write, artifact, and command path is canonical, project-root-relative, and inside task packet scope.

## Can Do

- Normalize in-root absolute paths to project-root-relative paths.
- Reject out-of-root, traversal, UNC, drive-root, symlink/junction escape, and secret paths.
- Compare read/edit scopes after canonicalization.
- Report path overlap between parallel task scopes.

## Cannot Do

- Grant edit access from read access.
- Allow broad edit globs without task-packet approval.
- Resolve ambiguous paths by guessing.
- Permit commands to use implicit working directories.

## Required Checks

- Convert absolute in-root paths to project-root-relative paths.
- Reject absolute out-of-root paths unless registered as an additional project root.
- Reject `..`, UNC paths, drive root escapes, symlink/junction escapes, and hidden secret paths.
- Normalize slashes to `/` in task artifacts.
- Compare case-insensitively on Windows.
- Require command working directory to be explicit.

## Required Output

For every implementation task, record:

- project root used
- normalized read paths
- normalized edit paths
- denied paths, if any
- command working directory
- overlap with parallel tasks, if any

## Stop Conditions

Stop when a path cannot be normalized safely or when edit scope overlaps another ready task without a DAG dependency.
