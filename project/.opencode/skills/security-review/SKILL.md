---
description: Security review patterns and best practices
---
# Security Review

## Purpose

Apply security review patterns to identify and mitigate vulnerabilities.

## Can Do

- Review security vulnerabilities in code
- Enforce security best practices (OWASP Top 10)
- Review authentication and authorization patterns
- Suggest secret management and env var usage
- Review input validation and sanitization
- Analyze dependency vulnerabilities
- Suggest security logging and monitoring patterns
- Review MCP server configuration, credential scope, read-only posture, network boundaries, and disabled-by-default status
- Review mortgage-pricing data privacy risks, borrower-data handling, audit logs, and secret boundaries

## Cannot Do

- Implement application features (harness enhancement only)
- Modify production code without task packet scope
- Access secrets or sensitive data
- Deploy to production without Release Agent approval

## Required Context

- Security standards and compliance requirements
- Existing security patterns and conventions
- Dependency inventory and known vulnerabilities
- Enabled MCP servers, data sources, and environment classification

## Required Outputs

- Security findings with severity ratings
- Vulnerability mitigation suggestions
- Security best practice recommendations
- Audit trail and evidence
- MCP and infrastructure access risk verdict
- SBOM/vulnerability/secret scan evidence when `cf_security_scan_*` is approved and available

## Stop Conditions

Stop and send a message when:

- Security standards are unclear
- Secret or sensitive data access is required
- Deployment target is not local/dev
- Scope expands beyond assigned task

## Quality Bar

- Critical vulnerabilities must be identified
- All findings must have mitigation suggestions
- Security review should be repeatable and auditable
- Findings should include specific file citations
