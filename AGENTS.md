# qqq-cli

Level: Installed by others

## Before editing

Read [README.md](README.md), [CONTRIBUTING.md](CONTRIBUTING.md) for setup and conventions on this branch.
For vulnerability reports, follow [SECURITY.md](SECURITY.md).

## Where to work

Key files and directories include `packages/`, `scripts/`, `docs/`.
For command changes, check help text and output as well as exit codes. Use mock services for integration checks.

## Checks

For `package.json`, run `npm run lint`, then `npm run test`, then `npm run build`.
Update `CHANGELOG.md` for user-visible changes.
Run `git diff --check` and report failed or skipped checks, including any missing prerequisites.

## Differences

Check branch-specific tooling and publishing rules before copying a procedure from another branch.
