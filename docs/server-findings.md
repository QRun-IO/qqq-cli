# UI API server findings from the terminal clients

Observed while building the CLI and TUI against QQQ 4.1.0-SNAPSHOT (`develop` 6ac64fc66, UI API 1.8.0) with
the sample app and MOCK authentication. Each is a candidate issue for `QRun-IO/qqq`; none is filed yet.

| # | Finding | How to reproduce | Client workaround |
|---|---|---|---|
| 1 | A bearer session UUID cannot continue an asynchronous process step: the job fails with `Permission denied for process state`. The same UUID as the `sessionUUID` cookie works. | `POST /manageSession` (MOCK), then `init` and `step` `sleepInteractive` with `stepTimeoutMillis=0` using `Authorization: Bearer {uuid}`; poll status. | Session sign-ins are sent as a cookie (`sessionCookie` option of the client). |
| 2 | Process `init` and `step` silently ignore a url-encoded `values` JSON field; only `multipart/form-data` is read. No 400. | `curl -d 'values={"sleepMillis":4000}'` runs with the default 1000 ms. | Clients always send multipart. A 415 or 400 would help. |
| 3 | `GET /jobs` answers 404 although `/version` lists `durableJobs` in `features`. | Sample server, `qqq job list`. | The CLI explains; the TUI footer shows `jobs n/a`. Either drop the feature flag when no job store exists, or serve an empty list. |
| 4 | `searchTablePossibleValues` with `ids: ["Narnia"]` on an INTEGER possible-value field returns 500 `QException (Error executing query)`. | `qqq api searchTablePossibleValues --path tableName=placeAddress --path fieldName=countryId --body-json '{"ids":["Narnia"]}'` | Clients only send ids that can parse for the field type. A 400 with `fieldErrors` would be right. |
| 5 | `searchTablePossibleValues` with `searchTerm` matches case-sensitively (or by prefix) on this source: `can` does not find `Canada`. | Same table, `{"searchTerm":"can"}` on `countryId`. | Clients fetch the first page and match client-side when the search returns nothing. Document the matching rule in the spec. |
| 6 | `GET /table/{t}/{pk}` returns `{ record: {...} }` while `query` returns `{ records: [...] }` with bare records; the design doc and the 0.1 CLI expected a bare record. | Any record. | Clients unwrap both. Worth a note in `UI-API-CLIENTS.md`. |
| 7 | Process `init` on `clonePeople` without records answers `ERROR` with `No records were selected…` only after `init`; `getProcessMetaData` says `minInputRecords` 0. | `qqq process run clonePeople`. | Clients show the message. The metadata could carry the real minimum. |
| 8 | `manageSession` has no documented username and password fields for `TABLE_BASED`, so a native client cannot sign in to such an app without the browser. | Spec `manageSession` request body. | `qqq login` refuses TABLE_BASED with a message. The design doc's nice-to-have "documented TABLE_BASED bearer recipe". |
| 9 | `searchRecords` returned no results for `Avery` although `person` has search fields; unclear whether the sample app configures a search provider. | `qqq search Avery`. | None; needs a look at the sample's search setup. |
| 10 | The sample app configures no uploaded-file archive table (`QJavalinMetaData.uploadedFileArchiveTableName`), so every bulk-insert `upload` step and `POST /uploads` fail with `UploadFileArchiveTableName was not specified in javalinMetaData`. Bulk load cannot be exercised against the sample. | `qqq api initProcess --path processName=person.bulkInsert --form 'values={"tableName":"person"}'` then step `upload` with a file. | None in the client. The sample needs an archive table (memory or filesystem backend) and the javalin setting; the Next UI acceptance fixtures may already have one. |
| 11 | The bulk-insert mapping suggester (`suggestedBulkLoadProfile`) maps one file column to a main-table field and to a child-table field with the same label (`Birth Date` to `birthDate` and `pets.birthDate`), with layout `TALL`; submitting the suggestion unchanged would try to build pets whose required fields are unmapped. The suggestion also has no `version`, while `bulkLoadProfile` has `"version":"v1"`. | Bulk insert `/tmp/people.csv` (First Name, Last Name, Email, Birth Date) into `person` with the local archive-table patch; read the `upload` step's values. | A client should drop child-table mappings that reuse a column already mapped to a main-table field, and choose `FLAT` when no child field is mapped. |

## Parked: bulk load in the CLI (branch `feat/m1-bulk-load`)

Bulk insert, mapping, bulk edit and bulk delete commands were started and parked on 2026-10-31 before any code
landed. What was established, for whoever resumes:

- The mapping steps (`fileMapping`, `valueMapping`) do not take the profile as a JSON object in `values`
  (HTTP 500, finding: `Non-serializable value in param map ... JSONObject`). The server reads flat string
  values (`BulkInsertStepUtils.getBulkLoadProfile`): `version` (`v1`), `fieldListJSON` (the field list as a JSON
  **string**: `fieldName`, `columnIndex`, `headerName`, `defaultValue`, `doValueMapping`, `clearIfEmpty`,
  `valueMappings`), `layout`, `hasHeaderRow`, `isBulkEdit`, `keyFields`; plus `savedBulkLoadProfileId` when a
  saved profile is chosen. The Next UI does the same (`bulk-load-models.ts` `profileSubmitValues`, and every
  value goes through `formValue` so objects become strings).
- `valueMapping` repeats once per field in `fieldNamesToDoValueMapping` (server values `valueMappingFullFieldName`,
  `valueMappingField`, `fileValues`, `mappedValueLabels`); each submit adds `mappedValuesJSON` (a JSON string of
  file value to table value) next to the flat profile values.
- Review: sending `doFullValidation=true` (even up front) makes the server run `validate` and show `review`
  again with `validationSummary`; the next submit executes. `false` skips validation.
- Bulk edit submits the changed fields plus `bulkEditEnabledFields` (comma list); an enabled field with an
  empty value clears it. Records come from `recordsParam=recordIds|filterJSON` on `init`.
- Saved profiles are the processes `querySavedBulkLoadProfile` (`tableName`, `isBulkEdit`),
  `storeSavedBulkLoadProfile`, `deleteSavedBulkLoadProfile`; results in `savedBulkLoadProfileList`.
