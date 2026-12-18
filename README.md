# qqq

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/QRun-IO/qqq-cli/badge)](https://scorecard.dev/viewer/?uri=github.com/QRun-IO/qqq-cli)

`qqq` is the command-line client and full-screen terminal UI for [QQQ](https://github.com/QRun-IO/qqq)
applications. It talks to a QQQ server only through the **UI API** (`/qqq/v1`), the same API the web UI
uses, so apps, tables, fields, processes, widgets and extensions all come from the server's metadata and
one binary works against any QQQ application.

This repository also holds the TypeScript libraries `qqq` is built on, for anyone writing their own CLI,
TUI or native client. See the [latest published release](https://git.kof22.com/QRun-IO/qqq-cli/releases/latest)
and the [changelog](CHANGELOG.md).

**Tier:** Product. This project targets [KofTwentyTwo standards](https://git.kof22.com/KofTwentyTwo/standards)
1.2.1. See the [security assessment](docs/security/best-practices.md).

- [Install](#install)
- [Quick start](#quick-start)
- [The terminal UI in 60 seconds](#the-terminal-ui-in-60-seconds)
- [Compatibility](#compatibility)
- [Packages](#packages)
- [Documentation](#documentation)
- [Development](#development)

## Install

Every install path below except npm ships the same single-file binary with the CLI and the terminal UI
(`qqq ui`); no Node or Bun is needed. Builds exist for macOS (arm64, x64), Linux (x64, arm64, glibc) and Windows (x64).

**macOS and Linux, curl installer** (to `~/.local/bin`; checks the download against the release's
`SHA256SUMS`). It installs the newest stable release, the same channel as Homebrew and Scoop;
`--version` pins one, `--pre` takes prereleases too, and `--dry-run` shows what it would download:

```sh
curl -fsSL https://git.kof22.com/QRun-IO/qqq-cli/raw/branch/main/scripts/install.sh | sh
curl -fsSL https://git.kof22.com/QRun-IO/qqq-cli/raw/branch/main/scripts/install.sh | sh -s -- --version 1.3.0 --dir /usr/local/bin
```

**Homebrew** (macOS and Linux, from [`QRun-IO/homebrew-tap`](https://github.com/QRun-IO/homebrew-tap);
installs bash, zsh and fish completions too):

```sh
brew install qrun-io/tap/qqq
```

**Scoop** (Windows, from [`QRun-IO/scoop-bucket`](https://git.kof22.com/QRun-IO/scoop-bucket)):

```powershell
scoop bucket add qrun https://git.kof22.com/QRun-IO/scoop-bucket
scoop install qqq
```

**Direct download**: pick `qqq-<os>-<arch>[.exe]` from the
[releases](https://git.kof22.com/QRun-IO/qqq-cli/releases) and check it against `SHA256SUMS`. On Alpine, use the npm package below.

**npm, CLI only** (the Gitea npm registry, Node.js 20 or later; no `qqq ui`, which says where to get it):

```sh
echo "@qrun-io:registry=https://git.kof22.com/api/packages/QRun-IO/npm/" >> ~/.npmrc
npm install -g @qrun-io/qqq-cli
```

**macOS, downloaded with a browser:** the binaries are not notarized yet, so Gatekeeper stops a binary a
browser downloaded ("cannot be opened because Apple cannot check it for malicious software"). Clear the
download flag once with `xattr -d com.apple.quarantine ./qqq-darwin-arm64` (or right-click, Open, in
Finder). Homebrew and the curl installer do not set the flag and are not affected.
**Windows:** the `.exe` is not Authenticode-signed yet, so SmartScreen may warn on first run (More info,
Run anyway). Scoop installs are not affected.

Check the install with `qqq --version` (it names the UI API range and whether the binary has the UI) and
`qqq doctor`.

## Quick start

The grammar is `qqq <noun> <verb> [arguments] [options]`, with global options anywhere. The examples run
against the QQQ sample server on `http://localhost:8077` (MOCK authentication, so no password); point
`--server` at your own server instead.

**Sign in.** OAuth2 and Auth0 servers use the device flow (or `--browser` for authorization code with
PKCE on a loopback redirect), TABLE_BASED servers ask for a username and password, MOCK and fully
anonymous servers get a server session. The first sign-in becomes the default profile.

```console
$ qqq login --server http://localhost:8077 --profile sample
Signed in to http://localhost:8077 (mock authentication) as profile "sample"; sign-in kept in the macos-keychain.
$ qqq whoami
key           value
------------  ------------------------------------------------------------
profile       sample (default)
server        http://localhost:8077
auth          mock session
apiVersion    1.8.0
extensions    esb 1.1.0
apps          6
...
```

**Query a table with a filter**, then **read one record**:

```console
$ qqq table query person -w "id <= 3" --fields id,firstName,lastName,email
Id  First Name  Last Name  Email
--  ----------  ---------  ---------------------
1   Avery       Sample     avery@example.invalid
2   Blair       Sample     blair@example.invalid
3   Casey       Sample     casey@example.invalid
(3 records; filter: id LESS_THAN_OR_EQUALS 3)

$ qqq table get person 1
Section          Field          Value
---------------  -------------  ---------------------
Identity         Id             1
Identity         First Name     Avery
Basic Info       Email          avery@example.invalid
Employment Info  Annual Salary  $75,003.50
...
associations: pets (--associations lists the child records)
```

**Run a process** with `-v` for values and `-r` for records. The CLI prompts for missing inputs on a terminal. When a completed process links to a record, the text output includes a `qqq table get` command for simple table and key names. In the TUI press `o` on the result to open a record. If there are several, choose one from the list. Enter still closes the result.

```console
$ qqq process run greetInteractive -r 1,2 -v greetingPrefix=Hi
Greet Interactive: starting
No Of People Greeted:  2

Id  First Name  Greeting Message
--  ----------  ----------------
1   Avery       Hi Avery null
2   Blair       Hi Blair null
(2 records)
```

**Edit process rows**

Run `qqq process describe <process>` to find inline row builders. A field like
`columnRows[].columnLabel` belongs to one entry in the `columnRows` array.
Use `--interactive` to enter the rows in order. After the initial rows, type `add`,
`edit 2` or `remove 2` to change the list. Press Enter to continue.

If your host includes QBit Studio and you have design permission, try these commands.

```sh
qqq process describe studioNewTable
qqq process run studioNewTable --interactive
qqq process run studioAddIndex --interactive
```

To save a private draft from a file, put the following JSON in `locations.json` and run
`qqq process run studioNewTable --no-prompt --values-json locations.json`. The process saves
a new draft each time. The example leaves publication off.

```json
{
  "tableLabel": "Storage locations",
  "columnRows": [
    { "columnLabel": "Lot", "columnType": "Text", "requiredColumn": true },
    { "columnLabel": "Depot", "columnType": "Text", "requiredColumn": true },
    { "columnLabel": "Bin", "columnType": "Text", "requiredColumn": true }
  ],
  "approveRelease": false
}
```

In the TUI, open `:studio` and select a saved draft. **Add a table to this app**,
**Add an index** and **Change an index** open the host's QQQ forms when available.
Tab moves through fields. Enter opens the current picker. F7 adds a row and F8
asks before removing the selected row. Ctrl+S continues to the next step.
Review the column order and any change to uniqueness before deciding whether to publish.

### Seeing a published change

An Assistant card labeled **Save and publish** covers the whole proposed design.
For a draft, ask to save without publishing. A separate **Create all records** card
can cover a batch of related rows. Use Review details before confirming it.

After publication or archive, the terminal invalidates cached definitions for that server.
The TUI reloads its Apps tree and search index on the QQQ `metadata.changed` and
`resync` events. An open form stays in place. If the menu cannot load, press Ctrl+R
outside the command line to try the metadata read again. Check the decision status
before attempting another write.

Run `qqq apps`, `qqq table list`, `qqq table describe <table>` or `qqq process list`
to recheck the catalog after changes from another client. These reads can use a previous
snapshot during a connection outage. A server refusal or missing resource clears cached
metadata. The server checks every operation with your sign-in.

Shell completion stays offline. Its cache is separate for each server, profile and
`QQQ_TOKEN` override. The new cache keys ignore files written by earlier releases.
Run `qqq cache refresh` to populate the menu for the current sign-in.
Run `qqq cache clear` to forget that server's current cache across profiles.

**Export** to CSV, XLSX, JSON or TSV.

```console
$ qqq table export person -w "id <= 5" --fields id,firstName,email -o people.csv
wrote people.csv (206 bytes, text/csv;charset=utf-8)
```

More of the grammar (`-o`/`--out` is always the output file; the sort is `--order`, prefix `-` for descending):

```sh
qqq table query person -g "(firstName = Avery OR firstName = Blair) AND birthDate > now(-40y)"
qqq table query person -w "lastName STARTS_WITH S" --order -id -l 5   # order by id descending, 5 rows
qqq table create pet --set name=Pixel --set personId=2 --set speciesId=Dog
qqq table bulk-insert person --file people.csv --dry-run          # map, validate and review; --yes loads
qqq home                                                          # what you may open, with the command for each
qqq find person                                                   # the command palette as a command
qqq api getTableMetaData --path tableName=person -Q 'fields.*.label'   # any of the 219 operations by id
eval "$(qqq completion zsh)"                                      # also bash, fish and PowerShell
```

| Noun | Verbs |
|---|---|
| `table` | `list`, `describe`, `query`, `count`, `stats`, `get`, `create`, `copy`, `update`, `delete`, `export`, `children`, `download`, `variants`, `columns`, `actions`, `bulk-insert`, `bulk-edit`, `bulk-delete`, `apis`, `api-doc`, `api-call`, `developer`, `widget-form` |
| `process` | `list`, `describe`, `run` (every step screen, async jobs with progress, Ctrl-C cancels on the server) |
| `home`, `find`, `apps`, `search`, `tail`, `whoami` | the landing page, the command palette, app homes (`--widgets`), global search, the live event stream, who you are |
| `report`, `saved-report`, `saved-view`, `share`, `bulk-profile`, `audit`, `widget`, `script`, `job`, `prefs`, `help-search` | reports and saved reports (pivots, schedules), saved views, sharing, saved bulk-load mappings, audit history, dashboard widgets as text, associated scripts, jobs, preferences, help |
| `api <operationId>` | any UI API operation by id: the escape hatch |
| `history` | everything you did in the CLI and the TUI on this profile, like a shell history (`history rerun <n>`, `history clear`, `--since`, `--grep`) |
| `print`, `printer` | print records (`print person 1 2`), table lists (`print list person -w ...`), text (`print text`), follow and cancel print jobs (`print job list\|status\|cancel`), printers and print agents (`printer list\|use\|show\|forget\|devices`); needs the printing extension |
| `extensions`, and one noun per extension | `esb`, `collab`, `health`, `alerts`, `assistant`, `sql-workbench`, ..., offered when the server has the extension installed |
| `login`, `logout`, `config`, `cache`, `completion`, `doctor`, `update`, `changelog`, `ui` | sign-in, profiles and settings, the metadata cache, shell completion, the environment check, update check, running release notes, the terminal UI |

**Output** is a table on a terminal and JSON in a pipe; `-O json|table|text|csv|yaml` (or `QQQ_OUTPUT`)
chooses, and `-Q` reshapes it with JMESPath, as `aws --query` does. Values are the server's labels and
display values; DATE_TIME values are shown in your zone (`--utc` for raw instants). Text filters (`~`,
`STARTS_WITH`, `ENDS_WITH`, quick search) ask for case-insensitive matching; `--case-sensitive` asks for
an exact-case match.

**Profiles and sign-ins.** Profiles name servers, as `aws --profile` does: `qqq --profile prod ...`,
`QQQ_PROFILE`, `qqq profile list|add|edit|use|remove` (each with a short name and a description; also
`qqq config profile …`), and Ctrl+O in `qqq ui` switches between them. Sign-ins live in the OS keyring (macOS Keychain,
Secret Service on Linux, DPAPI on Windows) or a 0600 file with `QQQ_KEYRING=file` for headless hosts.
OAuth2 tokens are refreshed before they expire; `qqq logout --provider-logout` also revokes them at the
provider. `QQQ_TOKEN` overrides everything with a bearer token, and `QQQ_PASSWORD` answers a
TABLE_BASED password prompt.

**Exit codes:** 0 ok, 1 error, 2 usage or bad filter, 3 auth, 4 server unreachable or rate limited,
5 not found, 6 validation, 70 server error, 130 interrupted. Every request carries
`X-QQQ-Client: cli/qqq-cli <version>` for the server's audit trail.

**Printing.** On a server with the printing extension (qbit-printing 2.x) and a print agent connected,
`qqq printer list` shows the printers (approved, exposed by their agent, formats), `qqq printer devices`
the agents and their health, and `qqq print person 1 2 --printer "Virtual PDF printer"` renders each
record as a record sheet, queues one job per record and follows them until they have printed (`--no-wait`
returns at once; `qqq print job status <id> --watch` follows later; `qqq print job cancel <id>` cancels a
job still queued). The printer given with `--printer` (or `qqq printer use`) is remembered per profile.
`qqq print list person -w "lastName = Odd" --order -id --columns id,firstName,lastName` prints a table list
of the whole result (up to 10,000 rows; `--page 2` for one page), and `some-command | qqq print text --title Log`
prints text. Add `--to-file [folder|file]` to any of them to save the PDF instead of printing (no path: the
download folder, with the stamped name exports use). In `qqq ui`, **Ctrl+P prints what you see** on every
screen: a record sheet, a table list of the grid (all rows or this page), or a screen's content (or the
screen as drawn), each page with the app's header and footer; **Save as PDF…** in the printer picker saves
it like a download. Tables print only where the server enabled Print
for them (qbit-printing 2.1 `registerAll` enables every table). For local testing without hardware,
`scripts/print-agent.sh` runs qqq-print-agent's virtual file printer, which writes each job to `~/Downloads`
(or `QQQ_PRINT_OUT`; `--dir` shows the folder).

[TRY-IT.md](TRY-IT.md) walks through every command against the sample server.

## My Dashboards

On servers with the `dashboards` extension, use `qqq dashboards browse` to open the guided library.
In `qqq ui` select **My Dashboards** under Work or type `:dashboards`. Enter opens a field,
action or data row. Choice lists filter as you type. The same workspace provides private copies,
sharing with users and roles, draft history, preview and publication.

With dashboards 1.1, select a linked row in the TUI or choose **Open record** in the guided CLI.
Esc in the TUI or Enter in the CLI returns to the same results. For scripts, `detail --record 1` opens
the first row on the selected page using the server-provided QQQ key. Unlinked rows remain readable.

```sh
qqq dashboards create "Dispatch"
qqq dashboards list --search Dispatch --page 1
qqq dashboards gallery "$id" --search Orders
qqq dashboards add "$id" table:orders --set "title=Orders by stage" display=bar category=stage binding=site binding2=service --preview
qqq dashboards add "$id" table:orders --set "title=Orders by stage" display=bar category=stage binding=site binding2=service
qqq dashboards controls "$id"
qqq dashboards show "$id" --filter West
qqq dashboards show "$id" --filter Site=West --filter Service=Express
qqq dashboards edit "$id" "$widget" --set width=12
qqq dashboards detail "$id" "$widget" --filter scope=West --filter scope2=Express --page 13
qqq dashboards detail "$id" "$widget" --filter West --row Ready
qqq dashboards detail "$id" "$widget" --filter West --page 2 --record 1
qqq dashboards detail "$id" "$pivot" --row Joliet --column Ready
qqq dashboards add "$id" layout --set display=note "title=Shift notes" "text=Review open orders first."
qqq dashboards add "$id" table:orders --set display=progress "title=Shipments" target=1000
qqq dashboards add "$id" table:orders --set display=line "title=Orders this month" category=placedAt grain=day dateField=placedAt period=month zone=America/Chicago
qqq dashboards publish "$id"
qqq dashboards share "$id" role "$role" viewer
qqq dashboards copy "$id" "My dispatch"
```

Use the IDs from `list` and `show`. Source keys and available fields are application-specific.
Use **Edit dashboard** to expose draft actions and **Preview** to return to reading. Run `controls` to see the current user’s filter keys, labels and permitted values. Repeat `--filter key=value` to combine conditions. A unique label works in place of the key. A bare value selects the first filter. Omit filters to open the dashboard with all authorized values. In the TUI, choose **Clear all filters** to reset the selection.

Matching records use 100-row pages. For example, page 13 starts at row 1,201 if there are that many matches. The CLI uses **Go to page** when the server offers it and follows **Next records** on older hosts.

Hosts with a registered table can also use the ordinary process runner. For example, `qqq process run addToDashboard_orders --filter-json query.json --values "title=Order count" "name=My orders"` makes a private dashboard from an authorized QQQ query.

Use `--json` for the full response. For automated publication, review the output of `qqq dashboards show "$id" --json` and retain its `state` unchanged. Then run `qqq dashboards publish "$id" --if-state "$reviewed_state" --yes`. If another editor saved a change, review the new draft before publishing.
`add` and `edit` only save drafts. Publishing requests a review of the latest draft and submits
that revision. Access grants do not grant access to the underlying records.

## The terminal UI in 60 seconds

`qqq ui` opens a classic full-screen terminal UI on the same profiles and sign-ins as the CLI:

```sh
qqq ui                                                    # the default profile; qqq --profile sample ui
qqq ui table query person -w "lastName STARTS_WITH S"     # open a screen directly, in the CLI grammar
qqq ui --check                                            # check the terminal and tmux setup, offer fixes
qqq ui --theme light                                      # high-contrast (default), classic or light
qqq ui --theme vt-green                                   # own background: black, paper, vt-green, vt-amber, vt-white, retro-blue, solarized-dark, solarized-light
qqq ui --brand Makers4                                    # the name the UI shows for itself (also QQQ_BRAND)
```

- **Branding**: the splash wordmark, the window title and About show `qqq` unless branded: `--brand`
  (or `QQQ_BRAND`), else the profile's brand (`qqq profile edit makers4 --brand Makers4`, or App name in the
  Servers dialog's profile form), else the name the binary was started as when it is not `qqq`. A copy or
  link of the binary named `makers4` opens the UI with no arguments, on the profile named `makers4` when
  there is one. CLI equivalents keep `qqq`.
- **Loading progress**: a screen that loads many parts (a record: its definition, the record, each child
  list and widget section, tags, collaboration) shows each part's progress and time. Settings (F9) >
  Loading progress picks a dialog in the middle of the screen (default; Esc hides it and the status line
  keeps the progress), a bar on the status line, or off; it shows only when the page is slow (default:
  over 750 ms) or always. `:loading dialog|bar|off`, `:loading always`, `:loading slow 1.5s`; saved in the
  config's `ui.loading`, and `QQQ_UI_LOADING` (e.g. `off` or `bar always`) overrides it for one run.
- **Editing**: Ctrl+E (or `i`) edits a grid cell in place; every save first checks whether someone else
  changed the record and asks; Ctrl+Z (`:undo`, `:undo list`) undoes your last saved change.
- **Live**: open grids and records follow changes made elsewhere (`:live on|off`); finished jobs and new
  comments become notifications (F9 > Work > Notifications; `:notify desktop|bell|off`).
- **Tabs and sessions**: Ctrl+T, Ctrl+W, Ctrl+PgUp/PgDn (`:tab`); `O` opens a record in a new tab. The
  tabs come back on the next start (`--fresh` skips it once, `:restore off`).
- **Keys**: `keys.json` in the config folder remaps keys or binds them to `:` commands (`:keys`,
  `:keys edit`). **Screen readers**: `--screen-reader` or `:reader on`.
- **Files**: `o` on a file field or attachment views it (images in kitty, WezTerm, Ghostty and iTerm2;
  text in a viewer; the rest in the default app).
- **Updates and release notes**: `qqq` checks for newer releases in the background (cached 12 h;
  `QQQ_NO_UPDATE_CHECK=1`, `CI=true`, or F9 > Settings > Check for updates on start turns it off;
  `qqq update` or `:update` checks immediately and shows the upgrade command for Scoop, Homebrew or npm).
  Running release notes are compiled into every build and viewable in `qqq ui` via F9 > Help > Release
  notes (`:whatsnew` / `:changelog`, with `]`/`[` version jump, `v` version picker, `/` filter, `u`
  check updates, and `c` copy upgrade command) or on the CLI with `qqq changelog`.

- **Home** is the landing screen: greeting and connection, counts, recently viewed records, quick actions,
  application cards, your work (jobs, alerts) and the instance's home widgets. F10, Reset comes back here.
- **The function-key bar** at the bottom is always right for the current screen: F1 Help, F2 Search,
  F3 View, F4 Edit, F5 Refresh, F6 Filter, F7 New, F8 Delete, F9 Menu, F10 Quit. When the terminal takes
  the F-keys, Esc then a digit (or Ctrl+digit) stands for F1 to F10.
  **Shift+F1…F10** are a second bank (Keys, Servers, SQL, Bulk, Metadata, Views, Copy, Export, History,
  Assistant), shown as a second bar row from 30 lines (`:fkeys one|two|auto`).
- **F2** is Search: records across tables (quick search), the main way into the data. **`/`** (or `.`, Ctrl+K)
  is the find-anything palette: any app, table, process, widget, report, record or command, searched as you
  type, fast on instances with thousands of tables. **Ctrl+O** switches servers, **Ctrl+P** prints what you see.
- **Ctrl+G** (or `:ask`) opens the Assistant panel: ask the server's assistant about the record or grid on screen
  (the assistant extension with a model provider; Ctrl+D drops the context). `qqq assistant ask "<question>"` is the same from the CLI.
- **F9 is the command center**: every action of the current screen and of the application, searchable.
- **`:`** opens a command line that speaks the CLI grammar (`:table query person -w "id <= 3"`,
  `:theme classic`, `:quit`), with history (Up, Down, Ctrl+R) and Tab completion. Commands that are not
  screens run in-process and show their output.
- Esc goes back, and the screen below keeps its cursor, filter and page. PgUp and PgDn page everywhere;
  Ctrl+F and Ctrl+B always work.

Grids page on the server, sort, filter with a guided builder or the grammar, quick search, show column
statistics and export; records open with their sections, child lists and next/previous; forms handle
contingent fields, uploads and validation; processes run as a wizard with progress and cancel. With the
printing extension, `p` (Print…) on a record or a grid selection opens a printer picker and the jobs are
followed in the status line (`print 1/3 RECEIVED`), with `:printjobs` for the recent ones. Keys, screens
and settings: [`packages/tui/README.md`](packages/tui/README.md).

## Compatibility

| | Supported |
|---|---|
| QQQ servers | UI API 1.6.0 up to, not including, 2.0 (QQQ 4.1.0-RC.15 or later). `qqq --version` prints the range; `qqq doctor` checks the server's version. |
| Extensions | Extension commands run when the server reports the extension in `GET /qqq/v1/version`; when it is missing, or older than the client needs, they exit 5 and say which. `qqq extensions` lists both sides. |
| Binaries | macOS arm64 and x64; Linux x64 and arm64 with glibc, and Windows x64 (`qqq ui` needs Windows Terminal or another ConPTY terminal). Release builds use native Windows x64 and macOS arm64 runners ([docs/ci-lanes.md](docs/ci-lanes.md)). |
| npm packages | Node.js 20 or later. `@qrun-io/qqq-ui-api-client` needs only `fetch` and Web Crypto (no Node built-ins), so it runs on Bun and Deno too; `@qrun-io/qqq-core` and the CLI use Node built-ins (files, keyring). |

Versioning: `qqq` and `@qrun-io/qqq-core` follow semver from 1.0.0. `@qrun-io/qqq-ui-api-client`
follows the UI API version of the document it is generated from (1.8.0 here), and
`@qrun-io/qqq-ui-api-conformance` has its own version. All four are released together; see
[CHANGELOG.md](CHANGELOG.md).

## Packages

| Package | Version | What it is |
|---|---|---|
| [`@qrun-io/qqq-cli`](packages/cli) | 1.3.1 | `qqq`, the CLI, and its program as a library (`runCli`) |
| [`@qrun-io/qqq-core`](packages/core) | 1.2.1 | the client kernel: sessions and keyring, metadata cache, filter grammar, forms, processes, records, render model, output formats. No terminal code |
| [`@qrun-io/qqq-ui-api-client`](packages/ui-api-client) | 1.8.2 | a typed TypeScript client generated from the merged UI API document (core plus 14 extensions), with OAuth2 device-flow and PKCE sign-in, token refresh and the realtime (SSE) stream |
| [`@qrun-io/qqq-ui-api-conformance`](packages/conformance) | 1.6.1 | a read-only conformance suite for any UI API server, and `qqq-dev-idp`, a local OIDC provider for testing native clients |
| [`packages/tui`](packages/tui) | in the binaries | `qqq ui`, the full-screen terminal UI (OpenTUI on Bun), bundled into every `qqq` binary; not an npm package |

All npm packages are published to the Gitea npm registry under `@qrun-io`.

A minimal client on the generated API, against the sample server:

```ts
import { createUiApiClient, createSession, unwrap } from '@qrun-io/qqq-ui-api-client'

const baseUrl = 'http://localhost:8077'
const { sessionUUID } = await createSession(baseUrl)          // MOCK; OAuth2 servers: deviceSignIn
const api = createUiApiClient({ baseUrl, sessionCookie: () => sessionUUID, clientChannel: 'tui/my-tui 1.0' })

const page = await unwrap(api.POST('/qqq/v1/table/{tableName}/query', {
  params: { path: { tableName: 'person' } },
  body: { filter: { criteria: [{ fieldName: 'id', operator: 'LESS_THAN_OR_EQUALS', values: [3] }], limit: 20 } },
}))
console.log(page.records?.map((r) => r.values.firstName))  // [ 'Avery', 'Blair', 'Casey' ]
```

`npm run mock` serves the merged document with [Prism](https://github.com/stoplightio/prism) on
http://127.0.0.1:4010, to build against without a server, and `qqq-ui-api-conformance --server <url>`
checks a server against the document.

## Documentation

| Document | What it covers |
|---|---|
| [TRY-IT.md](TRY-IT.md) | every CLI command and the TUI against the local sample server |
| [packages/cli/README.md](packages/cli/README.md) | the CLI package: install, configuration, environment, embedding `runCli` |
| [packages/tui/README.md](packages/tui/README.md) | `qqq ui`: keys, screens, the `:` line, settings, terminals that take keys |
| [packages/core/README.md](packages/core/README.md) | the client kernel's modules |
| [packages/ui-api-client/README.md](packages/ui-api-client/README.md) | the typed client: calls, sign-in, errors, realtime |
| [packages/conformance/README.md](packages/conformance/README.md) | the conformance suite and `qqq-dev-idp` |
| [docs/README.md](docs/README.md) | index of everything under `docs/` |
| [docs/extensions.md](docs/extensions.md) | the extension documents merged into the client |
| [docs/parity/feature-matrix.md](docs/parity/feature-matrix.md) | CLI and TUI status of every row of the web UI's acceptance matrix |
| [docs/server-findings.md](docs/server-findings.md) | UI API issues found while building the clients |
| [docs/release-runbook.md](docs/release-runbook.md) | how a release is cut, signed, published and packaged |
| [docs/packaging/README.md](docs/packaging/README.md) | the curl installer, Homebrew formula, Scoop manifest and platform notes |
| [docs/ci-lanes.md](docs/ci-lanes.md) | what CI runs: Linux verify and publish, macOS arm64 and Windows x64 lanes |
| [CHANGELOG.md](CHANGELOG.md) | every change by version |

The UI API itself is documented in QQQ:
[`UI-API-CLIENTS.md`](https://github.com/QRun-IO/qqq/blob/develop/docs/UI-API-CLIENTS.md) and
[`UI-API-CHANGELOG.md`](https://github.com/QRun-IO/qqq/blob/develop/docs/UI-API-CHANGELOG.md).

## Development

Node 20+ (CI uses 22) and npm workspaces for the four packages; Bun 1.4+ for the TUI and the binaries.

```sh
npm ci
npm run build && npm test && npm run lint
npm run test:tui                     # the TUI's tests (Bun)
node packages/cli/dist/main.js --help   # the CLI from the checkout; `... ui` runs the TUI from source with Bun
npm run generate                     # regenerate the client and the operations index from the document
npm run spec:merge-extensions        # remerge the extension documents (sample server running)
npm run binaries                     # dist/qqq-<os>-<arch>[.exe] with the UI, and SHA256SUMS; --host, --musl, --cli-only
npm run release                      # every release check, then the tag and publish commands (prints only)
scripts/verify-binary.sh dist/qqq-darwin-arm64 --server http://localhost:8077   # smoke a binary
```

The CLI runs on Node 20 and later and uses no Bun-only API; Bun is needed only for the TUI and the
binaries. CI is the shared Gitea `node.yaml` workflow (`.gitea/workflows/build.yaml`): build, test, lint and
a generated-code drift check on every push; it publishes nothing ([`docs/ci-lanes.md`](docs/ci-lanes.md)).

## Contributing, security, license

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, checks, commit and pull request rules (signed commits on `main`).
- [SECURITY.md](SECURITY.md): report vulnerabilities privately, never in a public issue.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Bugs and feature requests: [issues](https://github.com/QRun-IO/qqq-cli/issues).

Licensed under the [Apache License 2.0](LICENSE). QQQ itself is a separate project with its own license.

## Dashboard quick start

On a server advertising `dashboards`, run `qqq dashboards browse` to open the interactive library or `qqq dashboards list --json` for scripts. The full-screen terminal UI uses the same authenticated workspace. Save a draft, review the revision and publish it when ready for viewers. Data is always read with the caller's permissions.

**Target tier** Product · [KofTwentyTwo standards 1.2.1](https://git.kof22.com/KofTwentyTwo/standards) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)
