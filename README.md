# Do Migrate 4

PostgreSQL migrations for projects that deploy different Git branches to the same database. Requires Node.js 20 or later. See [Upgrading from v1, v2 or v3](MIGRATION.md) before the first deployment on an existing database. When the legacy rows match exactly the migrations above `@baseline`, the first run upgrades the metadata and applies new features below the marker in one transaction.

## Start a project

```sh
npm install do-migrate
npx do-migrate new create_users
```

Edit both files in `./migrations`. Use transactional SQL without explicit transaction control or psql commands. For example, put `CREATE TABLE users (id bigint PRIMARY KEY);` in `create_users.do.sql` and `DROP TABLE users;` in `create_users.undo.sql`.

```sh
npx do-migrate check
npx do-migrate --database example         # inspect without changing the database
npx do-migrate --database example --exec  # apply
```

The `order` file is the source of truth. Names are unique and case sensitive. Blank lines and lines beginning with `#` are ignored. The optional marker separates stable migrations above it from editable features below it. A plain list contains only features.

```text
create_users
add_payments
@baseline
add_invoices
add_invoice_indexes
```

## Branches and releases

- Run `do-migrate new add_notes` to append a feature or `do-migrate new add_notes --before add_invoices` to insert it before another feature. Fill in both SQL files. Empty and comment-only scripts fail validation.
- Resolve a Git conflict in `order` by arranging the feature names in the desired order. Commit the order and SQL files together.
- In branch CI, fetch the base ref and run `do-migrate check --against-ref origin/main`. This checks the stable prefix, both SQL hashes and snapshot compatibility without a database connection. Replace the ref with the branch or tag your project uses. The command checks migration compatibility only. Git ancestry is independent.
- For a release, run `do-migrate baseline` to move the marker to the end or `do-migrate baseline --until add_invoices` to promote an inclusive prefix. Commit the updated order with the release. Neither command needs PostgreSQL. Moving the marker backwards is rejected.
- Deploy with `do-migrate --exec`. An already applied feature that becomes stable is promoted in place.

Example npm version hook for an application with a tracked order file

```json
{
  "scripts": {
    "version": "do-migrate baseline && git add migrations/order"
  }
}
```

### How switching works

The planner keeps the common prefix by name and do SQL hash. It undoes the rest in reverse order using SQL stored in the database, then applies the desired suffix in file order. Switching from features `a, b` to `a, c` keeps `a`, undoes `b` and applies `c`. A change to feature undo SQL alone refreshes the stored undo without replay. Run `verify` to test the edited SQL before deployment.

Each run locks the configured schema and metadata table with a transaction-scoped PostgreSQL advisory lock, reads the latest state and builds a plan. The execution lock covers the entire transaction. Inspection does not create or alter the table. The `schema_versions` table holds current state, including the absolute position, type, SQL, SHA-256 hashes and execution timestamp. There is no separate audit table.

### Rollback

A branch behind the deployed baseline gets a **blocked** downgrade plan, even if it has no feature migrations. Rebase or merge the current main branch and resolve the order. The default dry run shows the proposed steps, including blocked operations. Execution rejects the whole plan before running any migration.

For a deliberate rollback, use the v4 runner with the target release's files. Enable downgrade only on that run.

```sh
do-migrate
do-migrate --exec --allow-downgrade
# Equivalent for one invocation
MIGRATOR_ALLOW_DOWNGRADE=true do-migrate --exec
```

The target stable history must be an exact prefix of the installed one. Even an authorized downgrade cannot rewrite a stable migration, turn it back into a feature or cross the installed snapshot boundary. Review undo SQL for data loss before rolling back. The migration runner cannot recover data deleted by a successful undo.

## Verify and compact

Provision a dedicated PostgreSQL server with the extensions, roles and PostgreSQL version used by the project. Set `MIGRATOR_SHADOW_DATABASE_URL` to a connection URL for a maintenance database on that server. The role needs `CREATEDB`. The runner creates randomly named databases from `template0` and drops only those it created, including on failure. It never uses the deployment connection for this work. Install a compatible `pg_dump` on PATH for the build job. Normal deployments need only Node.js and access to the target database.

```sh
export MIGRATOR_SHADOW_DATABASE_URL=postgresql://builder@postgres/postgres
do-migrate verify
do-migrate prune --keep 20
do-migrate prune --keep 20 --exec
```

`verify` restores the snapshot if present, applies stable SQL and then applies, undoes and reapplies the features. It compares schema dumps before and after the undo and after both applications. Test application-specific data invariants separately.

`prune` previews compaction of all stable migrations by default. Choose either `--keep N` to retain the latest N stable migrations or `--until NAME` to compact through a specific stable migration. Features stay editable. **Only prune a prefix already deployed to every database you need to upgrade.** The offline plan cannot check remote environments.

With `--exec`, prune replays the previous snapshot and the chosen prefix on the shadow server. It dumps the resulting schema and data using INSERT statements, restores the result in another empty database, compares the full dumps and verifies the remaining migrations. Only then does it replace `snapshot.sql` and `snapshot.json`, shorten `order` and delete the compacted SQL pairs. Review and commit these changes together. A failed restore or comparison leaves project files untouched.

The dump includes data created by migrations, including sequence state. It excludes owners and ACLs. Manage roles and grants separately. Keep migrations deterministic and self-contained. Anything they import may end up committed to the snapshot. No live application data is copied from the target.

| Target database | Outcome |
| --- | --- |
| Empty | Restore the snapshot, record its manifest, apply remaining stable and feature SQL |
| Already contains the exact compacted prefix | Replace the covered metadata with one snapshot row without undoing or replaying SQL |
| Missing part of the prefix | Stop with `SNAPSHOT_GAP`. Deploy the last pre-prune revision first |
| Different stable history | Stop with `BASELINE_DIVERGED` |
| Old release whose files still include the compacted prefix | Check the hashes and skip covered SQL |
| Release older than the installed snapshot | Stop with `BELOW_PRUNE_BOUNDARY` |

## Configuration and reporting

Use `do-migrate --help` or `do-migrate <command> --help` for command options.

| CLI | Environment | Default |
| --- | --- | --- |
| `--host`, `--port` | `MIGRATOR_DB_HOST`, `MIGRATOR_DB_PORT` | localhost, 5432 |
| `--user`, `--password`, `--database` | `MIGRATOR_DB_USER`, `MIGRATOR_DB_PASSWORD`, `MIGRATOR_DB_DATABASE` | postgres, empty, postgres |
| `--schema-name`, `--schema-table` | `MIGRATOR_DB_SCHEMA_NAME`, `MIGRATOR_TABLE_NAME` | public, schema_versions |
| `--path` | `MIGRATOR_FILES_PATH` | ./migrations from the working directory |
| | `MIGRATOR_ORDER_FILE` | order |
| | `MIGRATOR_DB_SSL`, `MIGRATOR_DB_SSL_CHECK`, `MIGRATOR_DB_SSL_CA` | false, false, unset |
| `--allow-downgrade` | `MIGRATOR_ALLOW_DOWNGRADE` | false |
| | `MIGRATOR_SHADOW_DATABASE_URL` | unset |

`--schema-name` selects the metadata schema. Qualify application objects in the SQL or configure the database search path. Legacy aliases `MITRATOR_FILES_PATH` and `MITRATOR_ORDER_FILE` remain available.

Use `--verbose` to include skips and `--json` for one structured report. A blocked dry run returns a plan with `blocked: true`. Execution errors exit nonzero. A successful step is provisional until the transaction commits. Collect the final status, reasons, timings and PostgreSQL error codes in CI logs.

## Node API

```ts
import Migrator from 'do-migrate';

const m = new Migrator({ migrations: { path: './migrations' } });
try {
  const plan = await m.inspect();
  if (plan.some(item => item.blocked)) throw new Error('Review blocked migrations');
  await m.migrate(event => console.log(event), plan);
} finally {
  await m.close();
}
```

The optional plan is compared with the freshly calculated operations under the lock. The runner never executes an arbitrary caller-supplied list. The API also supports `newMigration(name, before?)`, `baseline(until?)`, `check(ref?)`, `verify()`, and `prune({ keep, exec })`.

## Publishing npm and Docker releases

From the release checkout, sign in to npm and Docker Hub. The first Docker publish creates a Buildx builder named `do-migrate-multiarch` with the `docker-container` driver. Later runs reuse it and its cache. This leaves your default builder and Docker image store unchanged. To use an existing multi-platform builder in CI, set `BUILDX_BUILDER` to its name. Check its platforms with `docker buildx inspect "$BUILDX_BUILDER" --bootstrap`.

```sh
npm publish --dry-run
npm publish
```

The dry run prints the Docker command without invoking Docker. After a successful npm publish, the `postpublish` hook pushes one multi-platform image to `nim579/do-migrate`. Docker selects the native platform on Apple Silicon and x86-64 hosts.

A default stable release such as `4.0.0` updates `4.0.0`, `4.0`, `4` and `latest`. A prerelease or a publication with a different npm tag such as `--tag next` updates only the exact version.

If Docker fails after npm succeeds, the npm version is already published. Retry from the same checkout with `npm run docker:publish`. For a custom npm channel, keep the same tag on retry, for example `npm --tag next run docker:publish`. Preview a retry with `npm run docker:publish -- --dry-run`.

## Docker and tests

```sh
docker build -t do-migrate:4 .
docker run --rm --env-file .env -v "$PWD/migrations:/migrator/migrations:ro" do-migrate:4 --exec
npm run build
npm run lint
npm test
```

For the PostgreSQL integration suite, set `DO_MIGRATE_TEST_URL` to a dedicated test server with the same requirements as the shadow server and run `npm test`. Without it the three server tests are skipped.
