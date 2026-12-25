# Security Policy

## Supported versions

Security fixes are released for the latest major version only.

| Version | Supported |
|---------|-----------|
| 7.x     | ✅        |
| < 7.0   | ❌        |

## Reporting a vulnerability

**Please do not open a public issue for a security vulnerability.**

Report it privately through GitHub: [Report a vulnerability](https://github.com/MikeDev75015/mongodb-dynamic-api/security/advisories/new) (repository **Security** tab → **Report a vulnerability**).

Include, as far as possible:

- the affected version of `mongodb-dynamic-api`;
- a description of the issue and its impact;
- a minimal reproduction (entity, module configuration, request).

You can expect an acknowledgement within 7 days. Once the issue is confirmed, a fix is released as soon as possible and the advisory is published with credit to the reporter (unless you prefer to stay anonymous).

## Dependencies

Production dependencies are audited on every CI run (`npm audit --omit=dev --audit-level=high`) and the package is published from CI with npm trusted publishing (OIDC, no long-lived token).
