# Upgrading do-migrate to v4

You can move directly from v1, v2 or v3. Start with the **exact release running on each database**. You can include new feature migrations in the same deployment when all previously applied migrations are stable. Keep the old SQL files and a database backup until you have verified the transition.

## What changes

| Earlier behavior | v4 |
| --- | --- |
| Execution order inferred from timestamps | Explicit unique `position` and `type` on each row |
| Plain order file | Still supported. Every listed migration is editable until marked stable |
| V3 baseline creates a schema dump and rewrites history | `baseline` moves the marker in the file only |
| Implicit shrink or `@shrink` | `prune` generates a verified snapshot and removes only its stable prefix |
| Stable rows matched by name in v3 | Both SQL hashes and the order must match |
| Plan passed to the executor | Recalculated under lock. A supplied list is checked against the new plan |

## 1. Prepare each environment

1. Save a recoverable database backup, including the metadata table. Record the deployed Git revision, migration folder, order file, table and schema. Stop concurrent migration jobs while changing runner versions.
2. Check out the matching release and use the version-specific steps below. Keep deployed SQL and line endings unchanged. Postpone prune until every database has completed the conversion.
3. Compare the database rows with the released SQL pairs. Substitute your configured schema and table in the query.

```sql
SELECT name, do_hash, undo_hash, exec_date
FROM public.schema_versions
ORDER BY exec_date, name;
```

All three legacy versions used six columns. They did not record the stable boundary. Timestamps can tie, particularly in v1. The first v4 run assigns positions from the reviewed `order` and types from its marker. It checks the complete set of names and both hashes against the stored SQL and files. Only the operator can confirm that the order reflects the deployed history. A matching table alone cannot establish that the live schema was never edited manually.

If a released backfill has a one-line undo file such as `-- No-op: cannot restore previous values.`, keep its exact bytes. Place `@baseline` after the released migrations in the order file before running validation. V4 accepts this explicit marker with a reason only for stable undo files. Even `--allow-downgrade` cannot roll back that migration. Empty files and ordinary placeholder comments still fail validation.

### From v1

- Switch from `migrator inspect` to `do-migrate`, and from `migrator run` to `do-migrate --exec`. The interactive and single-remove commands are gone.
- Keep the original migration names. If you customized the action suffixes, rename the files to `NAME.do.sql` and `NAME.undo.sql` without changing their bytes.
- Remove `~inited~` only after confirming that each adopted migration has a matching database row and that its objects actually exist. V4 does not silently mark missing SQL as executed.
- Remove `~shrink~` or the documented `~shrink~~` spelling. Recover missing SQL pairs and the original order from Git or the deployed artifact. If a historical prefix was already discarded, follow **Incomplete history** below.
- Add `@baseline` immediately after the last released migration. Leave unfinished migrations below the marker.

| v1 | v4 |
| --- | --- |
| `-M`, `--migrations`, `MIGRATOR_MIGRATIONS_PATH` | `--path`, `MIGRATOR_FILES_PATH` |
| `-L`, `--list-name`, `MIGRATOR_MIGRATIONS_LIST` | `MIGRATOR_ORDER_FILE` |
| `MIGRATOR_SCHEMA_TABLE`, `MIGRATOR_SCHEMA_NAME` | `MIGRATOR_TABLE_NAME`, `MIGRATOR_DB_SCHEMA_NAME` |
| CoffeeScript callbacks and `destroy()` | ESM, promises and `await migrator.close()` |

### From v2

Keep the paired files and the plain order. For a release where all migrations are stable, run `do-migrate baseline`. For a mixed branch use `do-migrate baseline --until last_released_name`. Review the diff. The only expected edit is the new marker.

V2 could silently treat an omitted leading prefix as shrunk. Compare the entire table with the order, including rows before the first active name. Recover missing files before upgrading. Keep the misspelled `MITRATOR_FILES_PATH` and `MITRATOR_ORDER_FILE` aliases or change them to `MIGRATOR_FILES_PATH` and `MIGRATOR_ORDER_FILE`.

### From v3

If there is no `@shrink`, preserve `@baseline` and both SQL files for each active entry. Move the marker forward to the last released migration if needed.

If `@shrink` exists, check the table on **each** database first.

- **Already adopted** — the new init row is present with the expected hashes and the old rows are gone. Verify the actual schema against the released version. V3 could adopt after matching just one old row. Remove the `@shrink` section and move unused old SQL pairs outside the migration directory.
- **Still on the previous history** — use the pre-shrink Git revision for the conversion. Bring environments to a common, verified history before distributing a new v4 snapshot. An independently generated v3 init and the old individual migrations are different histories. V4 cannot infer equivalence from their names.
- **Partially adopted or changed baseline** — stop and reconcile on a copy. Check missing objects and data, including any migrations v3 skipped. Do not rerun v3 shrink as a way to repair a partial adoption.

For example, after confirming complete adoption, change this order

```text
init_2026
@baseline
invoices

@shrink
users
payments
```

to

```text
init_2026
@baseline
invoices
```

Keep `init_2026.do.sql` and `init_2026.undo.sql` byte-for-byte. V4 recognizes the standard generated v3 header and prevents its destructive schema-drop undo. The original v3 schema-only dump cannot recover rows it never contained. Restore required reference data through a reviewed follow-up migration. Replace the old `baseline --exec` hook with `baseline` and stage the order file in your release commit.

## 2. Run the conversion

Use Node.js 20+ and a v4 runner for every environment, including rollback jobs. When running from the repository, build with `npm ci && npm run build` and substitute `node bin/do-migrate.js` for `do-migrate`. In an installed application, point `--path` at the deployed migration directory. The default is now relative to the working directory.

```sh
do-migrate check --path ./migrations
do-migrate --path ./migrations --verbose
```

For a populated legacy table, review the plan before applying it. Both paths require the names and both SQL hashes of all existing rows to match.

| Legacy rows match | Expected plan |
| --- | --- |
| The entire order, including any features | Only `upgrade` |
| Exactly the migrations above `@baseline` | `upgrade`, then `add` for every new feature below the marker, in file order |
| Anything else, including only some features | `LEGACY_MISMATCH` before any changes |

For example, given this order and an existing database with only `users` and `payments`, the first run upgrades two metadata rows and applies `payment_index` at position 3. If the index creation fails, PostgreSQL rolls back both the metadata upgrade and the new SQL. Correct the feature and retry the same command.

```text
users
payments
@baseline
payment_index
```

With a plain order, the entire list must match. If an environment already has some features applied, convert it using its matching deployed files, then deploy the new features normally. Do not mark unreviewed features stable to force a match.

If you see `add` for every migration, stop and check the database, schema and table settings. A missing table looks like a new installation. An empty table can produce both `upgrade` and new work. Never use a fresh metadata table to bypass a mismatch on a live schema.

```sh
do-migrate --path ./migrations --exec
do-migrate --path ./migrations --verbose
```

The conversion needs permission to alter the existing table. V4 adds `position bigint` and `type text`, backfills both, and enforces constraints in the same transaction. Matching legacy migrations do not execute SQL during conversion. The second inspection should contain only skips.

```sql
SELECT position, name, type, exec_date
FROM public.schema_versions
ORDER BY position;
```

Check the stable prefix and feature suffix. If the conversion transaction fails, fix the reported cause and repeat inspection. After a successful conversion keep using the v4 runner even when deploying older application tags. Older runners cannot interpret the snapshot row or populate the new columns.

## 3. Resume deployments

- Enable `do-migrate check --against-ref origin/main` once the reference branch uses the new format and is fetched in CI.
- Run `do-migrate verify` on a dedicated shadow server. See [shadow configuration](README.md#verify-and-compact).
- Run `do-migrate --exec` normally. Keep `MIGRATOR_ALLOW_DOWNGRADE` unset. Pass `--allow-downgrade` only when restoring an earlier release with a compatible v4 order. Prepare v4-compatible copies of old rollback artifacts with the correct stable markers before relying on them.
- Wait until every supported database has the chosen prefix before running `prune --exec`. Retain the migrations needed for your rollback window. Rehearse a fresh restore and an existing database upgrade on copies.

## Incomplete history

Run `do-migrate --path ./migrations` without `--exec` against the affected database. The offline `check` command cannot compare files with database rows. Check whether the existing rows match the whole order or exactly the stable part. A marker cannot fix a changed SQL hash or a missing historical file.

| Diagnostic | How to proceed |
| --- | --- |
| Only in order | Check for missing stable rows or partially deployed features. Only a completely new feature section may be added during conversion. |
| Only in database | Check for a previously deployed feature, a renamed migration or an incomplete checkout. Recover the matching deployed order and SQL files. |
| Changed SQL | Compare the named do or undo file with the archived release. Even CRLF vs LF changes the hash. |
| Snapshot present | Convert using the matching pre-prune release before deploying the snapshot. |

Use `--json` for `details.onlyInDatabase`, `details.onlyInOrder` and `details.changed` when comparing pairs. Changed files include both SHA-256 hashes without exposing SQL. Review the marker, order and any planned feature additions before executing.

`LEGACY_MISMATCH` means that the files do not describe the rows on that database. Check the original Git tag, both SQL hashes, line endings, legacy file paths and the actual metadata table. V1–v3 sometimes retained old undo SQL after file edits. Recover the historical files from the release artifact or the stored `do_sql` and `undo_sql`, preserving exact bytes. Review before committing them. Move orphaned pairs outside the directory.

If you cannot reconstruct a complete, replayable history, stop the automatic conversion. Rebuild and compare a candidate schema and required reference data on an isolated copy, then plan a project-specific reconciliation. A downgrade flag cannot bypass this check. Do not delete the live metadata table, invent missing hashes or copy production data into a Git snapshot.
