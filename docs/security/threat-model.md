# QQQ CLI and TUI threat model

Reviewed 2026-12-17 for 1.5.0. This is the technical assessment for the maintainer’s
K22-SEC-30 review.

## Product and actors

The CLI, terminal UI and TypeScript packages let operators and automation query a
selected QQQ instance, run processes and manage dashboards. A displayed record key
identifies a requested object. Only the server can grant access.

| Actor or component | Access and trust |
| --- | --- |
| Operator or script | Controls the profile, arguments, input and destination files. Other local accounts must not read credentials. |
| QQQ instance and identity provider | Authenticate the caller. Treat response metadata, Assistant proposals and row text as untrusted input. |
| Distribution services | Supply packages, standalone executables and update metadata to the workstation. |

## Data flows and trust boundaries

```mermaid
flowchart LR
   Operator -->|arguments and stdin| Client[CLI or TUI]
   Client <-->|session credential| Store[OS store or local file]
   Client <-->|HTTPS| QQQ[QQQ UI API v1]
   Client -->|output| Sink[Terminal or files]
   Registry -->|packages and binaries| Client
```

## External interfaces

| Interface | Direction and data | Authentication and validation |
| --- | --- | --- |
| Profiles, environment, flags, stdin and files | In. Server address, options, imports, filters and record selection | Local user permissions. Validate profile and parsed command before any write. |
| Browser login and session store | Both. Login result and credentials | Keychain, Secret Service or DPAPI. Headless and explicit file mode rely on file permissions. |
| QQQ UI API v1 | Both. Metadata, records, processes, dashboards and Assistant actions | Session and Core permissions. The client checks extension support and response shape. |
| Terminal, JSON output, exports and cache | Out or local. Values, diagnostics, metadata and files | The operator controls the destination. Keep exports and shell history private. |
| Installers and registry | In. Versioned code and downloads | Check protected tag, published digests and signed provenance before distribution. |

## Assets

Session secrets, profile identity, downloaded records, command history, approved actions
and the executable supply chain.

## Threats and controls

| ID | Boundary | STRIDE | Threat | Likelihood | Impact | Control | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | Profile | Spoofing | A lookalike service collects a sign-in. | Medium | High | Verify the selected server and TLS before login. Protect local profiles. | Operator check |
| T2 | Row selection | Tampering | A shifted key list opens another row. | Medium | High | The dashboard adapter requires aligned rows and keys, a valid table, an in-range index and a printable key. | Tested |
| T3 | Assistant | Repudiation | A proposal is confused with a completed change. | Medium | High | Match the review to its action and confirm the intended change. Preserve the server audit record. | Host check |
| T4 | Workstation | Information disclosure | Headless credentials or redirected output leak to another account. | Medium | High | Prefer the OS store. Restrict the fallback file, logs and exported data. | Operator check |
| T5 | Terminal | Denial of service | A large result exhausts memory or blocks input. | Medium | Medium | Page through records and exercise cursor handling. Set host query budgets. | Residual |
| T6 | Record access | Elevation of privilege | A copied destination grants access after a share is revoked. | Low | High | Read through the ordinary authenticated record operation. Recheck permissions on the server. | Host check |

## Residual risks and release decision

The file fallback does not protect against another process running as the same user. A
compromised installer could replace every local control. The release owner must verify
each native binary, signing coverage, SBOM and provenance. EX-0018 covers enrollment and
EX-0019 covers runner registration only. Neither covers missing artifact signatures.

Review the [reporting policy](../../SECURITY.md) and [fuzzing evidence](fuzzing.md)
before release. See the [release runbook](../release-runbook.md) and
[row adapter](../../packages/core/src/extensions/dashboards.ts).

## Review log

| Date | Candidate | Reviewer | Review |
| --- | --- | --- | --- |
| 2026-12-17 | 1.5.0 | OpenAI Codex under maintainer direction | Compared with 1.4.0. Reviewed optional dashboard 1.1 record links, CLI selection, TUI navigation and the 1.0 fallback. No new listener or credential store. |
