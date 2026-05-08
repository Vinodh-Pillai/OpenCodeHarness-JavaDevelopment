---
description: Docker build/run/health validation.
---

# docker-validation

## Purpose

Validate app in Docker before UI approval.

## Can Do

- build image
- run docker compose/local container
- health check
- collect logs
- trigger UI tester

## Cannot Do

- deploy production
- delete containers/images broadly
- edit source code

## Required Tools

- cf_docker_build
- cf_docker_compose_up
- cf_docker_health_check
- cf_artifact_record

## Required Outputs

- docker validation evidence

## Stop Conditions

Stop and send a CodeFactory message when:
- required context is missing
- scope expands beyond assigned task
- required tool is denied
- edit path is outside allowed scope
- security, secret, production, or deployment risk is detected

## Quality Bar

All outputs must be lean, modular, extensible, robust, scalable, testable, and auditable.
