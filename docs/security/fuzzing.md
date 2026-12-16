# Event and URL fuzzing

Run `npm ci`, `npm run build` and `npm run fuzz`. The [generator](../../scripts/fuzz.mjs)
uses a deterministic xorshift32 sequence seeded with 20261216. Each of the 1,000
iterations covers both boundaries. The [build job](../../.gitea/workflows/build.yaml)
runs on pull requests and branch pushes including main. The weekly run also uses a
rotating seed for 20,000 iterations. [Release checks](../../scripts/release.mjs)
run 20,000 iterations before every release.

- [Realtime events](../../packages/ui-api-client/src/realtime.ts) must preserve the
  generated ID, event name and JSON or text across LF and CRLF framing. Comments
  produce no event. Incomplete frames must never throw.
- [URL redaction](../../packages/ui-api-client/src/redact.ts) must remove synthetic
  values from both query and fragment, including mixed-case and encoded names.
  Unrelated parameters must survive byte-for-byte. A second pass must be identical.

The seed corpus includes empty strings, Unicode, delimiters, malformed percent
escapes, control characters and structured JSON. Each fragment uses at most 256
tokens. Iterations are capped at 100,000. Generated data stays in memory and is
never executed or sent to a server. No credentials or user profile are needed.

Use the command printed on failure, for example
`node scripts/fuzz.mjs --seed=20261216 --iterations=42`. Maintainers must minimize
the failing input, add it to the client regression suite and fix or triage it before
merging. Report sensitive findings through the [private channel](../../SECURITY.md).
Revisit the input boundaries whenever protocol handling changes.
