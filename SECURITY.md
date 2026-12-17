# Security policy

## Supported versions

| Version | Supported |
|---|---|
| Current stable CLI 1.3.x and core 1.2.x, UI API client 1.8.x and conformance 1.6.x | yes |
| 1.0.x (`qqq` 1.0, `@qrun-io/qqq-core` 1.0, `@qrun-io/qqq-ui-api-client` 1.8, `@qrun-io/qqq-ui-api-conformance` 1.6) | yes |
| 1.0.0 release candidates, 0.x | no, upgrade to the latest stable release |

Fixes are released as a new patch version of the affected packages and binaries.

## Reporting a vulnerability

**Do not report security problems in public issues, pull requests or discussions.**

Email **security@qrun.io** with:

- what is affected (the CLI, `qqq ui`, a package, the installer or the packaging) and its version
  (the first line of `qqq doctor`);
- how to reproduce it, and what an attacker gains;
- whether the problem is in this client or in the QQQ server (server problems are handled through
  [QRun-IO/qqq](https://github.com/QRun-IO/qqq/security)).

When private vulnerability reporting is enabled on this repository, you can also use
[Report a vulnerability](https://github.com/QRun-IO/qqq-cli/security/advisories/new).

We acknowledge reports within 3 business days (at most 7 calendar days) and send an initial
assessment within 14 days. We keep you informed during remediation and coordinate disclosure
with you, normally within 90 days. We disclose sooner when a fix is available or active
exploitation calls for an earlier warning. We credit you unless you ask us to omit your name.

## Scope notes

Things in scope include: how sign-ins and tokens are stored (OS keyring, the `QQQ_KEYRING=file` store),
OAuth2 device and PKCE flows, handling of server-supplied file names and content, the curl installer and
its checksum verification, and the release binaries.

`qqq-dev-idp` (in `@qrun-io/qqq-ui-api-conformance`) approves sign-ins without a password by design. It
is for local development and tests only; running it where others can reach it is not a vulnerability in
this project.

## Dependencies

Dependabot watches the npm workspaces and the TUI's Bun lockfile ([.github/dependabot.yml](.github/dependabot.yml)).
Never commit secrets: use `QQQ_TOKEN` or the keyring, and keep tokens and private hostnames out of
issues and logs you share.

## Response targets

Report suspected vulnerabilities privately to [security@qrun.io](mailto:security@qrun.io). Include the affected version, minimal reproduction using synthetic data, expected behavior and impact. Omit credentials, customer data and session tokens. Keep details out of public issues and logs.

We aim to acknowledge the report within 7 days and provide an initial assessment within 14 days. Remediation targets are 7 days for critical issues, 30 days for high severity, 90 days for medium severity and the next maintenance release for low severity. Coordinate disclosure with the security team, normally within 90 days.
