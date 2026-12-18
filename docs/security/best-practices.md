# OpenSSF Best Practices assessment

[Repository maintainers](../../.github/CODEOWNERS) own this assessment. Reviewed on
2026-12-16. Review by 2027-03-15, every 90 days thereafter and before each minor or
major release.

The CLI is an open-source Product with a [public mirror](https://github.com/QRun-IO/qqq-cli)
and a [canonical Gitea repository](https://git.kof22.com/QRun-IO/qqq-cli).
Enrollment is outstanding. [EX-0018](https://git.kof22.com/KofTwentyTwo/standards/pulls/65)
proposes relief for enrollment alone. Verify the merged register before relying on
it. Review the evidence by 2026-12-31. Coverage ends at enrollment or on 2027-01-16
UTC, whichever comes first. A pending proposal cannot authorize release.

## Evidence for the [passing criteria](https://www.bestpractices.dev/en/criteria/0)

| Area | Evidence and outstanding work |
| --- | --- |
| Basics and licensing | [README](../../README.md) documents purpose, installation and use. [LICENSE](../../LICENSE) grants Apache-2.0 rights. [CONTRIBUTING](../../CONTRIBUTING.md) covers change submission and review. |
| Changes and releases | [Changelog](../../CHANGELOG.md) and [runbook](../release-runbook.md) describe versioning, tags and verification. Confirm the signed tag and public downloads for each release. |
| Reporting | [Security policy](../../SECURITY.md) provides a private channel and response timeframes. Maintainers must verify actual response history. |
| Quality | [Build](../../.gitea/workflows/build.yaml) runs generation, TypeScript, Node, TUI, coverage and [fuzzing](fuzzing.md). Confirm required checks on the forge. |
| Security and analysis | [Workflows](../../.gitea/workflows) define secret, dependency, source and workflow scans. Maintainers must review hosted results and attest to training, review practice and outstanding findings. |

Before release, maintainers must register the project or obtain a dated exception.
Record the verified project URL in [assurance.json](assurance.json), link its badge in
the README and reconcile the provider's answers with this evidence. Recheck any open
criteria at the next review. This assessment makes no claim of a passing badge.
