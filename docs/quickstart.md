# Skyhook Quickstart

Status: **guide** — from `npm install` to a scheduled seeder, in ten minutes, with no database.

Self-hosted content seeding — discover URLs, enrich them, optionally tag them with
an LLM, and push them into your own database.

## 1. Install

```bash
git clone https://github.com/seven-lynx/skyhook.git
cd skyhook
npm install
```

> Skyhook isn't published to npm (the `skyhook` name is taken by an unrelated
> project). To use it as a dependency elsewhere, install from GitHub instead:
> `npm install github:seven-lynx/skyhook#v0.6.0`.

## 2. Try it (offline, no database)

Skyhook ships with example seeders and works out of the box in **stage** mode
(writes to local JSONL, no database required):

```bash
node bin/skyhook.js list           # see the example seeders
node bin/skyhook.js run example    # run the example seeder (offline staging)
node bin/skyhook.js tui            # interactive terminal menu
node bin/skyhook.js serve          # web GUI + JSON API at http://localhost:4173
```

The headless-browser discovery tier is optional and off by default. Its driver,
`playwright`, is an **optional dependency** — `npm ci` installs it when it can and
does not fail the install when it cannot — so this tier is the only thing that
needs it. To use it: `npm i playwright && npx playwright install chromium`. On a
host that never enables the tier, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` skips the
browser download.

## 3. Connect your database

```bash
node bin/skyhook.js connect   # wizard: provider → credential → table → column mapping
```

`connect` probes the project, lists the tables your credential can read, and writes `storage` plus a
`schema.json` that the live table actually accepts (the credential goes to `.env`). `storage test`
prints the verdict again at any time, without writing. What follows is the same thing by hand.

Create a `skyhook.config.json` at the repo root to pick a storage provider (the
file is gitignored in Skyhook's own checkout, so a fresh clone starts without one;
your project may track its own). See [docs/storage.md](storage.md) for the full
mapping. Example (Supabase):

```json
{
  "storage": {
    "provider": "supabase",
    "schemaFile": "config/schema.json"
  }
}
```

The credential goes in `.env`, never in the config file — a config the project tracks is
one `git add` from publishing the key. Supply the pair there instead:

```ini
SUPABASE_URL=https://YOUR_PROJECT.supabase.co
SUPABASE_SERVICE_ROLE_KEY=sb_secret_...
```

`skyhook connect` writes those two lines for you. The key is read from `.env` only — a
`serviceRoleKey` in `skyhook.config.json` is ignored, and Skyhook says so at startup when it
finds one. `SUPABASE_URL` is not a secret and may live in either, with the config file winning.

`.env.example` lists every key that file may set — copy it and fill in only what you
need; the values in it are empty on purpose, and a test fails if one is not.

## 4. Schedule

```bash
node bin/skyhook.js enable hackernews --cadence daily
node bin/skyhook.js run-due          # run everything due now
node bin/skyhook.js emit-timer       # regenerate the systemd timer unit
```

## 5. Tag with an LLM (optional)

Configure your local or remote model in `skyhook.config.json` → `tagging`, then
use the GUI's **Pipeline → Tagging** card (or `detectModels()` programmatically).
See [docs/tagging.md](tagging.md).

## 6. Offline tagging pipeline (optional)

Pull untagged URLs out of your database into a local SQLite copy, tag them
offline, and upload tags/attributes/quality back. See
[docs/pipeline.md](pipeline.md):

```bash
node bin/skyhook.js pull             # pull untagged URLs → offline SQLite DB
node bin/skyhook.js tag              # run the offline LLM tag worker
node bin/skyhook.js upload           # push staged URLs + tags back to storage
```

## Layout

```
seeders/            # your seeder scripts (seed-*.js)
config/             # categories.json, schema.json, tagging prompt + vocab
src/                # core, engine, adapters, interfaces
systemd/            # skyhook-seed.service/.timer templates
```

## More docs

[authoring seeders](authoring-seeders.md) · [storage](storage.md) ·
[tagging](tagging.md) · [pipeline](pipeline.md) · [multi-node](multi-node.md) ·
[API](api.md) · [deployment](deployment.md)
