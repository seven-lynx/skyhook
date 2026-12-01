# Storage Adapters

Status: **contract** — an adapter and `config/schema.json` are what a user's database depends on.
A new provider is a row here in the same commit.

Skyhook writes discovered URLs through a pluggable **`StorageAdapter`**. Pick one
in `skyhook.config.json` → `storage.provider`.

## Providers

| Provider | Needs | Best for |
|---|---|---|
| `stage` (default) | nothing | offline JSONL staging (air-gapped / test runs) |
| `sqlite` | nothing (local) | fully self-contained local database |
| `supabase` | `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` | hosted Postgres via Supabase |
| `postgres` | `connectionString` (or `POSTGRES_URL` / `DATABASE_URL` / `PG*` env) | direct Postgres connection |

`skyhook init --provider` and `skyhook connect` offer exactly the providers an install ships, and the
roster is derived from the modules in `src/adapters/storage/` — so a new provider is one module there,
its row above, and nothing else. There is no second list to keep in step.

No adapter creates its table, except `sqlite`, whose file Skyhook owns.

## Connect a database (wizard)

`skyhook connect` writes `storage` and `schema.json` from what the target actually has, instead of
leaving both to a hand edit:

```bash
node bin/skyhook.js connect             # Supabase is the preselected provider
node bin/skyhook.js connect --dry-run   # print the plan and write nothing
```

It asks for the provider, the target and the credential (input hidden), probes the project, lists
the tables that credential can read, then suggests `canonical field → your column` for the table you
pick. `--table`, `--columns`, `--schema`, `--db` and `--yes` make it non-interactive; credentials
then come from the environment (`SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`, `POSTGRES_URL`).
`--extra approved=true,wilson_score=0`, `--no-extra` and `--conflict-key url` set the fixed values
and the upsert key without a prompt.

It also prints the table's row count once the table is chosen, and says so if
`@supabase/supabase-js` is missing, because a push cannot run without it.

Three rules it enforces, so a wizard cannot create the problem it is meant to remove:

- **A credential is written to `.env` only.** `skyhook.config.json` gets `provider`, `schemaFile`
  and (for SQLite) `dbFile`. A config file can be tracked in the repository that owns the database,
  and a key inside it is one `git add` from being published. The wizard refuses to write `.env` in a
  repository whose `.gitignore` does not list it (`--force` to override, deliberately).
- **Re-running is a no-op.** An existing mapping is the starting point, not something to overwrite:
  `conflictKey`, every column already mapped (a custom `title → headline` survives, because the
  suggestion cannot rediscover it) and the `extra` block are kept, a field with no mapping is filled
  from the real columns, and a mapped column the table no longer has is dropped by name. A file whose
  content would not change is not rewritten — `.env` included, line endings included.
- **It never rewrites the template.** Run inside the Skyhook source checkout, `config/schema.json`
  is the file every `init` copies, so the wizard asks for `--schema <path>` there instead.
- **It never runs DDL.** A table the credential cannot see is an error naming the visible ones; a
  missing table in `storage test` prints the `create table` it would need.

No adapter creates its table either, except SQLite, whose file Skyhook owns. Against Postgres or
Supabase a missing table is the driver's own error at the first write, so a typo in `schema.json` — or
a `schemaFile` that does not resolve — cannot leave a junk table in a database Skyhook does not own.
`storage test` is the read-only way to find out before the rows are staged, and it prints the
`create table` that fixes a missing one.

## Verifying a connection

```bash
node bin/skyhook.js storage        # provider, target host, table, mapped columns
node bin/skyhook.js storage test   # probe + one mapping verdict, missing columns named, row count
```

`storage test` is read-only. It asks the provider what it can see, checks every mapped column and
every `extra` key against the real table, and exits non-zero when a push would be rejected — which is
the failure a hand-edited mapping produces after the rows are already staged. The Supabase probe is
the Data API's OpenAPI document at `/rest/v1/`, so it also works before `@supabase/supabase-js` is
installed.

## schema.json — field mapping

Each adapter maps Skyhook's **canonical fields** onto your table/columns:

```json
{
  "table": "links",
  "conflictKey": "url",
  "columns": {
    "url": "url",
    "title": "title",
    "description": "description",
    "og_image_url": "image_url",
    "category_id": "category_id",
    "subcategory_id": "subcategory_id",
    "source": "source",
    "language": "language",
    "published_at": "published_at",
    "seeder_score": "seeder_score"
  },
  "extra": { "approved": true }
}
```

- `table` — the table to write to.
- `conflictKey` — unique column used for upsert dedup.
- `columns` — canonical field → **your** column name. Unmapped fields are dropped.
- `extra` — fixed values merged into every row (e.g. `approved: true`).

A file that does not parse stops a `push` with `schema <path> is not valid JSON:
<message> (check config/schema.json)` — the path is the one being read, so a
trailing comma in a hand-edited file names itself.

## Supabase

```json
{
  "storage": {
    "provider": "supabase",
    "schemaFile": "config/schema.json"
  }
}
```

The credential itself belongs in `.env`, not here: a config file is often tracked by the project it
belongs to. Set `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` there — `skyhook connect` writes both
lines for you. The service-role key is read from `.env` only: a `serviceRoleKey` under `storage` in
`skyhook.config.json` is ignored, and Skyhook names it at startup when it finds one. `url` is not a
secret and may live in either, with the config file winning. Uses the service-role key (bypasses RLS).

## SQLite

```json
{ "storage": { "provider": "sqlite", "dbFile": ".skyhook/skyhook.db" } }
```

The table is created automatically from `schema.json` columns (all TEXT, with the
conflict key UNIQUE). No external service needed.

## Stage (default)

Writes one JSONL file per `source` into `stagedDir` (default `.skyhook/staged`),
idempotent by URL. Pull the files to a machine with DB access to `push` later.
