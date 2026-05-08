# Security Rules

## Secrets Protection

- Never commit secrets to version control
- Use environment variables for sensitive data
- Never log passwords or API keys
- Run security scans before deployment

## Input Validation

- Validate all user inputs
- Sanitize external data
- Use parameterized queries
- Escape HTML/JS outputs

## API Security

- Authenticate all API requests
- Authorize based on user roles
- Rate limit public endpoints
- Log security-relevant events

## Dependency Security

- Run `npm audit` before commits
- Update vulnerable dependencies immediately
- Review new dependencies carefully
- Pin dependency versions in production

## Security Checklist

- [ ] No hardcoded secrets
- [ ] Input validation for all external data
- [ ] Authentication on protected endpoints
- [ ] Authorization checks on sensitive operations
- [ ] Rate limiting on public APIs
- [ ] Security headers configured
- [ ] HTTPS enforced in production

## Quick Link

Security rules apply to all projects.
Language-specific rules: `../typescript/`, `../python/`

