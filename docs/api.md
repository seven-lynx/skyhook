# HTTP API

Status: **contract** — the web GUI and remote peers code against it. Additive changes only, and a
new route is a row here in the same commit.

`skyhook serve` (default `http://127.0.0.1:4173`) exposes a JSON API over Node's
built-in HTTP server — zero framework, CORS open. It's the same API the web GUI and
remote peers use, so anything the GUI can do, `curl` can too. The listener is
loopback-only unless `--host` says otherwise.

## Auth

When `remote.token` or `SKYHOOK_REMOTE_TOKEN` is set, every **POST** is rejected
unless it carries `Authorization: Bearer <token>` (or `x-skyhook-token`). Both are
accepted at once rather than one overriding the other: the configured secret is what
this node presents to a peer, while `SKYHOOK_REMOTE_TOKEN` is the per-launch
credential the desktop shell generates for its own window. GETs stay open, which is
why the listener binds `127.0.0.1` unless `--host` names another address, and why a
non-loopback bind with no token is refused at startup instead of warned about.

With no token and the default bind, the API is reachable from this machine only —
fine for a single-box install, not for a LAN or the internet.

A browser page on another origin sends a preflight first, and the answer allows
`Content-Type`, `Authorization` and `x-skyhook-token` — so a GUI pointed at a peer
(`apiBase()`) can POST with either credential. CORS is still `*` with no per-origin
allow-list: the token is the only thing standing between a foreign page and a
mutating route, and GETs are open to it.

## Request bodies

`POST` bodies are JSON. A body over 1 MB answers `413 { error: "request body too
large" }` and unparseable JSON answers `400 { error: "request body is not valid
JSON" }` — neither hangs the request, and the listener keeps serving.

## Endpoints

### Seeders & scheduling

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | `{ ok, seeders, scheduled, due, errors }` — `due` excludes a running seeder |
| GET | `/api/status` | Summary + due list (`dueList` and `running` both exclude/include as their names say) |
| GET | `/api/seeders` | All seeders (`?filter=`, `?tier=news\|evergreen`, `?scheduled=1`) |
| GET | `/api/seeders/:source` | One seeder |
| GET | `/api/categories` | Category + subcategory list |
| GET | `/api/due` | Seeders due now; a seeder already running is not due |
| GET | `/api/history/:source` | Recent runs |
| POST | `/api/run` | `{ sources: [], parallel? }` → `{ started, skippedRunning, forwarded, … }` |
| POST | `/api/schedule` | `{ source, cadence?, isNews?, maxAgeDays?, node? }` |
| POST | `/api/enable` | `{ source, cadence? }` |
| POST | `/api/disable` | `{ source }` |
| POST | `/api/seeders/preview` | Preview metadata for a new seeder |
| POST | `/api/seeders/new` | Create a seeder |
| POST | `/api/seeders/delete` | `{ source }` |

### Runtime & logs

| Method | Path | Description |
|---|---|---|
| GET | `/api/running` | `{ running, batch: { total, completed, remaining, etaMs } }` — each `running` entry carries `elapsedMs`, `expectedMs` and `etaMs` from the seeder's last duration; a `task:*` or pipeline job has no history and reports both as `null` |
| GET | `/api/logs/:source` | Tail a live log (`?tail=N`) |
| POST | `/api/stop` | `{ source? }` — stop one or all runs |
| GET | `/api/timer` | Current timer plan |
| POST | `/api/timer` | Regenerate `.skyhook/skyhook-seed.timer` |

### Staging, analytics & curation

| Method | Path | Description |
|---|---|---|
| GET | `/api/staged` | Staged rows (`?source=`) |
| POST | `/api/staged/import` | `{ rows }` — import from a peer (needs `allowRemote`) |
| GET | `/api/stats` | Analytics (`?source=`) — `total`, `seeders`, `bySource` / `byCategory` / `bySubcategory` / `byLanguage` |
| GET | `/api/cache` | Staged + discovery cache listing |
| POST | `/api/cache/prune` | `{ filter, soft? }` — delete staged URLs |
| POST | `/api/cache/clear` | `{ source, kind? }` — clear staged (`kind:"discovery"`) |
| POST | `/api/push` | Push staged results → storage |

### Pipeline & tagging

| Method | Path | Description |
|---|---|---|
| GET | `/api/pipeline` | Offline pipeline status |
| POST | `/api/pipeline/:kind` | Run a pipeline job (`tag`, `push`, or any `pipeline.jobs` key) |
| GET | `/api/tagging/tasks` | The task list: `{ tasks: [{ key, label, description?, gap?, reprocess?, minTags? }] }` — `description` is the one sentence a confirmation shows |
| GET | `/api/tagging/missing` | Counts of URLs missing category/subcategory/tags/content-type/quality/attributes |
| GET | `/api/tagging/models` | `{ models, errors, configured, provider, status }` — probe the active platform for downloaded models, plus `status` (`{ provider, baseUrl, reachable, version, loaded, error }`) describing what is loaded right now. Read-only: it never starts a provider |
| POST | `/api/tagging/models/load` | `{ model, provider? }` — start a local Ollama when it is down, then load the target: Ollama preloads it with `keep_alive` and no prompt; LM Studio unloads any loaded model and loads the target |
| POST | `/api/tagging/models/unload` | `{ model?, provider? }` — eject: release that model (Ollama `keep_alive: 0`, LM Studio's native unload) or, with no model, everything the provider reports loaded. Answers `{ ok, provider, model, unloaded, alreadyUnloaded }`; a 502 carries the refusal |
| POST | `/api/tagging/run` | `{ task, model?, provider?, minTags? }` — launch a targeted LLM gap-filling pass (loads model first if needed) |

### Settings

| Method | Path | Description |
|---|---|---|
| GET | `/api/settings` | Node settings (id, allowRemote, peers, tagging platform) |
| POST | `/api/settings` | `{ allowRemote?, taggingPlatform?, flaresolverr? }` — toggle node mode or select the active LLM platform. `flaresolverr.exePath` and `.url` are config-only: a body carrying either answers 400 |
