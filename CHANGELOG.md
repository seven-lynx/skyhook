# Changelog

Release history, newest first. The README's **Status** paragraph describes the
current release; this file keeps every release, because that paragraph is
rewritten each time. Versions follow semver, entries follow
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Skyhook is not published to npm: a release is a git tag, a GitHub release and —
once the desktop track ships — a signed installer.

## [Unreleased]

### Added

- The mark is a crane hook. `skyhook-logo.svg` is redrawn as a cable in the accent token feeding a
  12.5/96 ice bowl with an open throat — twice the previous monoline's weight, so it survives the
  16 px title bar and the 24 px taskbar button where a 7/96 stroke was a hairline. The master itself
  ships as `src/gui/icons/logo.svg` and is the document's first `rel="icon"`, so a browser tab gets
  the vector instead of a downscale of `icon-192`.

### Changed

- *Check for updates now* asks before it installs. The release it finds is offered in the notice
  window with *Update now* and *Later*, and `update.status.json` records `available` until the click;
  the launch check still takes what it finds, because the toggle is the consent there. A copy
  installed before this release updates through that older path once, which is how it reaches this
  one.
- The app icons' plate is a rounded rect (22% radius) with real alpha in the corners, and its border
  drops to 5% now that the mark carries its own margin. `maskable-512` stays full-bleed square: an OS
  mask crops it, and a transparent corner there is a white corner.
- `src-tauri/icons/icon.ico` carries seven entries — 16, 24, 32, 48, 64 and 128 as 32-bpp DIBs with a
  1-bit AND mask built from the alpha, and 256 as a PNG — where it carried one 256 px PNG that Windows
  rescaled three times for three different surfaces. `icons/icon.png` joins the bundle list for the
  non-Windows targets.

### Fixed

- A replaced `icon.ico` now reaches the taskbar. The window sets its icon explicitly when it is built
  instead of leaving the default to the shell, which is where a tile drawn for the previous identity
  could outlive the file it came from.

## [0.6.1]

### Fixed

- `upload --dry-run` writes nothing. The flag gated only the staged-URL insert, so a dry run pushed
  the local tag, attribute and quality backlog into storage and marked every row synced; the three
  row uploaders now take the flag, and a dry run reports what it would have sent
  (`src/core/offline-pipeline.js`).
- A model Ollama lists as `name:latest` resolves when the config names the bare model. The resolver
  compared ids exactly, so a model made with `ollama create` was refused as "not listed" while the
  preload and unload paths already matched canonically (`src/adapters/tagging/index.js`).

## [0.6.0]

### Added

- Ollama is started on demand. `tagging.ollama` (`autoStart`, `exePath`,
  `startTimeoutMs`, `keepAlive`) makes a user-started LLM task bring a local
  `ollama serve` up when it finds it down — `skyhook tag`, the GUI **Load model**
  button, the **Start tagging** card and `POST /api/tagging/run` all end in the same
  ensure — then preload the configured model with `keep_alive` and no prompt. A model
  that is not pulled is refused with the `ollama pull` command; nothing is downloaded
  behind a request. Only a loopback base URL is ever started, so a Pi pointed at the
  PC's Ollama still spawns nothing.
- A status indicator: `GET /api/tagging/models` returns `status` (`{ provider,
  baseUrl, reachable, version, loaded, error }`) and the Pipeline tab shows it as a
  chip beside the model list. It is read-only — a page load or a poll never starts a
  provider.
- **Eject** — `POST /api/tagging/models/unload { model?, provider? }` releases a model
  (Ollama `keep_alive: 0`; LM Studio's native unload) or, with no model, everything the
  provider reports loaded. The Pipeline tab's **Eject** button sits beside **Load model**
  and is disabled while nothing is loaded; `skyhook tag --eject` releases at the end of a
  pass, and `tagging.ollama.ejectAfterTask: true` does it for every pass. Nothing loads a
  model before you ask: the preload only ever follows a user-started task.
- `skyhook backup` — copies the seeder-state DB, the offline tagging DB, the known-URLs index and
  the JSON state into `<dataDir>/backups/<stamp>/`, each SQLite file through SQLite's own online
  backup API so a run is safe while the tagger writes. `--keep N` prunes the oldest copies,
  `--include-staged` adds the staged JSONL, and `--dry-run` reports the set without creating it.
  It has no HTTP route and no GUI code: a `pipeline.jobs` entry is the button.
- The console's **Tagging Gaps** cards are doors, not counters. A card with a number opens a
  confirmation that names the task, the rows waiting, the task's own one-line description, the model
  list and — only where the task takes one — the minimum tag count; confirming starts the same
  `task:<key>` job the Pipeline toolbar starts. Every shipped task now carries that `description`
  in `GET /api/tagging/tasks`.
- An estimate per running job. `GET /api/running` entries carry `expectedMs` and `etaMs` from the
  seeder's last recorded duration, the status bar gains a `2 running · ETA 3m 10s` segment with each
  source in its tooltip, and every row of the dashboard's running list prints its own countdown. A
  seeder that has never run, and a `task:*` or pipeline job, report no estimate and the console
  draws `—` rather than a number nobody can keep.
- The logo is drawn rather than rasterised: `skyhook-logo.svg` is the master — a hoist, the cable,
  the ring it hangs from and the payload — and `logo-96.png`, the header derivative, keeps a
  transparent background instead of a plate. The app icons keep the `--bg` plate, because a maskable
  icon has to fill its safe zone and a taskbar tile on a light theme needs a ground.

### Changed

- The default LLM provider is Ollama. `tagging.providers` ships as
  `[ollama, lmstudio]`, so an install with no `skyhook.config.json` tags through
  Ollama and the Settings picker lists both. A user's own `providers` array still
  replaces the default wholesale. LM Studio's native-API model management is
  unchanged.
- The pipeline's **Start tagging** card resolves and preloads its model like
  `skyhook tag` does, instead of assuming the model was already in memory.
- `skyhook connect` is idempotent. An existing `schema.json` is the starting point instead of
  something to overwrite — `conflictKey`, every mapped column (a custom `title → headline`
  survives) and the `extra` block are preserved, a field with no mapping is filled from the real
  columns, and a mapped column the table has lost is dropped by name. New `--extra k=v,…`,
  `--no-extra` and `--conflict-key` flags set them without a prompt.
- The wizard's writers skip a file whose content would not change, so a repeat run leaves
  `skyhook.config.json` and `.env` untouched (line endings included). The chosen table now reports
  its row count, and a missing `@supabase/supabase-js` is named before the first push rather than
  after it.
- The desktop window shows one identity. Its title bar already carries the icon and the name, and the
  command bar repeated both, so the console's brand block now steps aside when the shell hosts the
  page. A browser tab renders exactly as before, and the API endpoint stays in the status bar.
- Settings names the LLM platform. The picker printed the provider id, so a box pinned to LM Studio
  read `lmstudio (http://127.0.0.1:1234/v1)` and looked like a stale label rather than a choice; it
  now reads *Ollama* / *LM Studio* from one map, and a line under the select says when the active
  platform was pinned in the runtime settings instead of being the shipped default.
- Every button in the console carries a hover tip — the 19 in the markup that had an `aria-label`
  and nothing visible on hover, and the ones the renderers build (seeder cards, the running and due
  lists, pipeline verbs, curation, the inspector's actions, log tabs, palette rows, and every
  modal button through `mkBtn`).

### Fixed

- The updater says what it did. Every step — `checking`, `up-to-date`, `downloading`, `installing`,
  `failed` — is written to `update.status.json` beside `updates.json` in the data folder, with both
  versions, a timestamp and the message, and **Check for updates now** answers in a small window
  instead of printing to a console a release build does not have. `installing` is written from the
  exit hook, because on Windows the app is gone by the time the download call returns — which is
  where an update that verified an installer and changed no version used to leave no trace at all.
- A GUI model load is no longer aborted at 15 s. Every request shared one ceiling while the server
  allows a load 180 s (Ollama) or 120 s (LM Studio) and answers the load route only when the model is
  in memory — so the browser printed `Load failed: Request timed out (15s)` on a box whose model landed
  seconds later, and **Run task**, which awaits the load, never started. The request seam moved to
  `src/gui/api-client.js` (the first GUI module a test can import), where the load gets its own ceiling
  and the message names the wait it was given; `test/gui-client.test.mjs` fails if that ceiling ever
  drops below either server's (#70).
- The console's *Auto-refresh* switch survives a repaint of the Settings pane:
  opening, leaving and returning no longer leaves the box ticking over a
  scheduler that never heard it, and loading `/#/settings` directly now arms it.
  The persisted choice is restored on load rather than on a Settings visit.
- `storage test --table T` checks the table it names. The flag was advertised by `help storage` and
  did nothing — the probe always used `schema.table` — so a candidate table could not be tried before
  `skyhook connect` moved the mapping onto it. The verdict now follows the table that was probed, and
  `schema.table` stays the write target, so a pass can never be read as a verdict on another table.
- `push --dry-run` stops calling every staged row new on the default provider. The stage adapter
  appends to the very JSONL the measurement would be taken against, so it never had an answer to
  give: it now says it cannot compare, instead of reporting `0 already present` and a new count
  nothing checks. The staged/held split is reported only by an adapter that can point at a table,
  and a dry run over an empty set says so rather than printing an empty note.
- `skyhook init` and `skyhook connect` read one provider roster. Each kept its own copy of the list
  and the adapters kept a third, so a fifth provider needed three edits and nothing failed when the
  copies disagreed — `init` could refuse a provider the wizard offered. The registry now reports the
  roster from the modules it ships (#66).
- A seeder could be inspected and nothing said so. A click on a row's body picked it, but the row's
  most clickable cell opened the log instead, the palette offered Log / Run / Schedule, and an empty
  inspector said "Nothing selected" without saying how to change it. Each row and card now has an
  **Inspect** action, the palette has `Inspect: <source>` from any section, both surfaces show a
  pointer cursor, and the empty inspector names the three ways in.
- The postgres adapter no longer creates its target table. Constructing it ran
  `CREATE TABLE IF NOT EXISTS`, so a typo in `schema.json` — or a `schemaFile` that did not resolve —
  left a junk table in a database Skyhook does not own, and the read-only inspector had to open a pool
  of its own to avoid writing. A missing table is now the driver's error at the first write, and
  `storage test` still prints the `create table` that fixes it (#62).

## [0.5.1]

### Added

- `skyhook connect` — a wizard that wires a database instead of leaving it to a hand-edited
  `schema.json`: it probes the project (PostgREST's OpenAPI document for Supabase, a read-only
  `information_schema`/`PRAGMA` handle for Postgres and SQLite), lists the tables the credential
  can reach, and suggests the canonical-field → column mapping from the columns that actually
  exist. `--table`, `--columns`, `--schema` and `--yes` make it non-interactive.
- `skyhook storage` and `storage test` — what Skyhook is pointed at, and a read-only verdict on the
  mapping: every mapped column and `extra` key checked against the live table, with the row count.
  A missing table prints the `create table` it needs rather than creating it.
- `push --dry-run` reports how many staged URLs are new and how many the target already holds,
  through the adapter's own existence check, and writes nothing. `--source` and `--limit` narrow
  what a real push sends.

### Changed

- Credentials belong in `.env`, never `skyhook.config.json`: the wizard writes the key there and
  refuses a project whose `.gitignore` does not cover it, because a consumer's config may be
  tracked. `docs/storage.md` said `.env` "overrides config"; config wins, and the doc now says so.
- The desktop app's menu bar is grouped into *File*, *Run*, *Settings* and *Help* instead of one
  flat list of seven commands: the update toggles and *Open Settings…* (`Ctrl+,`) moved into
  *Settings*, and *Help* gained *Documentation*, *Report an issue* and a native *About* dialog.
  The tray keeps a short list of its own, with *Show Skyhook* added.

### Fixed

- The desktop shell reports the version it is: `src-tauri/Cargo.toml` stayed at `0.4.2` while the
  release was `0.5.0`, and the updater's up-to-date line prints `env!("CARGO_PKG_VERSION")` from
  that manifest, so an installed 0.5.0 build said `up to date (0.4.2)` (#56).
  `test/desktop-guard.test.mjs` now fails when `package.json`, `tauri.conf.json` or
  `Cargo.toml` disagrees with the others, and `docs/deployment.md` names the fourth.

## [0.5.0]

### Added

- A desktop application (Tauri + a bundled Node sidecar): a WebView2 window
  around the same server, the run schedule owned in-app on Windows, and a sidecar
  the shell supervises and stops with the window. State lives in the app data
  directory the shell passes to the sidecar, not the launch directory.
- In-place updates for the desktop app: it checks `latest.json` on the Release once
  per launch behind a *Check for updates automatically* toggle, verifies the
  download's minisign signature and its signed version, then installs passively.
  Building the installer now needs `TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; `npm run desktop:dist` also writes
  `latest.json` beside the artifacts.

### Fixed

- `GET /api/due`, `/api/status` and `/api/health` no longer report a seeder that is
  already running as due, and `POST /api/run` answers `skippedRunning` instead of
  starting a second child for it.
- A browser page on another origin can POST with its token: the CORS preflight now
  names `Authorization` and `x-skyhook-token`, not just `Content-Type`.
- A request path ending in a long run of slashes is trimmed by a loop instead of a
  right-anchored regex, so it cannot be made to backtrack quadratically.
- `skyhook serve` warns on stderr when no `skyhook.config.json` sits beside the
  working directory, naming that directory and the path it looked for. A run started
  from the wrong `WorkingDirectory` used to boot on the defaults and answer with the
  two built-in cards, with nothing in the log to say why.
- `tag --max N` bounds the URLs tagged in *that run* rather than the lifetime
  checkpoint, so `--max 1` on a database tagged before the flag no longer exits
  before tagging anything, and `--max N` no longer processes `N - checkpoint`
  rows. The run summary reads `N processed this run (M lifetime)`; the returned
  `processed` is still the lifetime total, with `processedThisRun` beside it.
- A failing CLI command prints one line and exits 1 instead of an unhandled-rejection
  stack. `SKYHOOK_DEBUG=1` keeps the stack for debugging, and the taxonomy is no longer
  read at import, so `skyhook help` works next to a `skyhook.config.json` that does not
  parse.
- Test fixtures are `gitignore`d, and the config suite removes its `.tmp-*` root in an
  `after()` hook instead of a trailing line a red test skips: 84 empty `.tmp-config-*`
  directories had accumulated in one checkout.
- The generated icons composite on `--bg` read out of `styles.css` rather than a
  hardcoded navy, and the 96 px header logo gets that backdrop too: it was a white tile
  on the dark bar. A test now fails if the stylesheet, the manifest and `index.html`
  disagree about the colour.
- The Settings remote-control toggle issues one request per click again: its listener was
  bound on every visit to the section, so four visits turned one click into four
  `POST /api/settings` calls, each carrying the state its own render had seen.
- The dashboard's empty states use the shared `.empty` rule instead of an inline
  padded paragraph.
- The console's due panel and its two due counters no longer offer a Run button for a
  seeder that is already running.

## [0.4.3]

### Added

- The web GUI is an operator workbench: a section rail with a per-section
  navigator, a draggable pane layout (splitters, collapse to a head strip, `F6`
  cycles regions), a selection-driven inspector that charts the source's recent
  runs and offers the common actions, a log dock that follows the live run with
  an elapsed timer, and a status bar. Above 720 px a `#/log/:source` link is the
  dock's deep link; between 721 and 1180 px the inspector becomes a sheet.
- `Ctrl/Cmd+K` opens a command palette over views, actions and seeders, with the
  same confirm-and-run path as the buttons.
- `.env.example` — the tracked list of every environment key `.env` may set,
  with no values in it, and a test that fails if one ever appears.
- `tag --reask-no-tags` — put the rows the model answered with no tag back to
  the model, once, after the prompt or vocabulary changed.
- Focus rings, named landmarks and a contrast pass bring the console to WCAG AA
  (26 measured pairs), and icons carry one base size so an unsized `<svg>` can no
  longer take over the row it sits in.

### Fixed

- Feed and page text is hardened where CodeQL reported it (#37): a feed title or
  description is stripped until no tag remains, an HTML entity decodes once
  (`&amp;lt;` stays the text `&lt;` instead of becoming `<`), a peer URL loses
  its trailing slashes without a backtracking regex, and the `tagging` job's
  console line takes its task name as an argument rather than as a format
  string.
- A pushed `v*` tag now starts the CI workflow that builds the desktop installer.
  `ci.yml`'s `on.push` listed branches only, so the tag-only `desktop` job — guarded
  to `refs/tags/v` — could never fire and a release attached no artifacts (#35).
- `tag --requeue-untagged` now converges. A URL the model answers with no
  surviving tag is recorded as `:no-tags` instead of being offered again on
  every pass, so the tail reaches zero instead of re-buying the same URLs.
- `tag` resolves the configured model against what the provider lists before the
  first batch: an already-downloaded model is loaded, an id carrying a
  quantisation suffix (`…@q4_k_m`) resolves on its base id, and an id the
  provider does not have is refused with the ids it does have, rather than
  failing mid-run.
- A dashboard row's result text renders a double-encoded minus as a minus.

### Changed

- The bundled runtime and CI move to Node 24 LTS (CI also tests 22);
  `engines.node` is now `>= 22`. Node 20 reached end-of-life on 2026-03-24.

## [0.4.2]

### Fixed

- The upload path is lossless and idempotent: every emitted value is mapped
  through `tagging.enums` (booleans included), and all three upload loops page
  by `rowid` keyset instead of `LIMIT/OFFSET` — an offset over a predicate the
  loop itself cleared used to upload about half the backlog.
- `url_tags.source` is one configured value, and the staged-row existence check
  is batched.
- `tag --retry-failed` and `tag --requeue-untagged`, plus two GUI buttons, make
  stranded rows reachable without deleting resume markers.

### Changed

- One canonical pass fills tags, attributes and quality from a single model
  response, and the task prompts quote the same vocabulary as the writer.

## [0.4.1]

### Added

- LM Studio model management: list and load models, and `ensureModelLoaded`.

## [0.4.0]

### Added

- Cloudflare bypass tier (FlareSolverr), opt-in per seeder — for bot-protected
  sites that answer 403/503.
