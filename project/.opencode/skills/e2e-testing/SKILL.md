---
description: End-to-End testing patterns and best practices
---
# E2E Testing

## Purpose

Apply end-to-end testing patterns to ensure full application flow coverage.

## Can Do

- Review E2E test coverage and quality
- Enforce E2E testing patterns (page objects, fixtures, async patterns)
- Suggest E2E test frameworks (Playwright, Cypress, Selenium)
- Review test isolation and parallelization
- Suggest E2E test optimization patterns
- Review test reporting and failure analysis
- Apply visual regression testing patterns

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Access browser automation without proper tool permissions

## Required Context

- Current E2E test framework and setup
- Test environments and deployment targets
- E2E test execution pipeline

## Required Outputs

- E2E test coverage analysis
- Test execution results and failure analysis
- Test optimization recommendations
- Test reporting snapshots

## Stop Conditions

Stop and send a message when:

- E2E test framework is unclear
- Browser automation access is denied
- Environment isolation is not available
- Scope expands beyond assigned task

## Quality Bar

- E2E tests should cover all critical user workflows
- Tests should be fast, reliable, and maintainable
- Test flakiness should be identified and fixed
- Test results should be actionable
