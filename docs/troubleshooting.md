# Troubleshooting

Status: **runbook** — what to do when a run has already gone wrong.

Every section is symptom, cause, one command. Nothing here changes behaviour; if a
command below reveals a bug, the bug is the thing to fix, not the workaround.

---

## The worker says another tagger is already running

**Symptom** — `skyhook tag` exits immediately with
`another tagger is already running (lock file is fresh)`.

**Cause** — `pipeline.offlineDb`'s directory holds a `.tagger.lock`. It is written on
start, and removed on exit or on a `SIGINT`/`SIGTERM` stop. A worker stopped in a way
that runs no handler — the desktop app's `taskkill /F`, a crash, a closed terminal —
leaves it behind, but the file names its owner's PID, so a lock whose process is gone
is reclaimed by the next run at once. The 15-minute age rule
(`src/adapters/tagging/offline-worker.js`, `TAG_LOCK_STALE_MS`) now covers only a lock
with no readable PID — a truncated write, a hand-made file.

**Command** — check `skyhook status` first: `tag` reclaims a dead worker's lock on its
own. If it still refuses and nothing is running, the lock is either younger than 15
minutes with no PID in it or names a live process — delete `<offlineDb dir>/.tagger.lock`
by hand only after asking whether a second terminal, the GUI or a scheduled task holds it.

## The worker starts but every batch fails

**Symptom** — `[fail] Batch 1 failed (1 consecutive): …` and no rows are written.

**Cause** — the provider is unreachable, or `tagging.model` names a model the endpoint
does not serve. A model the provider *has* is loaded before the first batch
(`resolveTaggingModel`), and a local Ollama is started if it is down; a model that is
not **downloaded** is refused before the first row, with the `ollama pull` command in
the message. The similar-looking 400 whose body mentions `system` is handled
automatically (the prompt is merged into a user message and retried).

**Commands**

```bash
curl http://127.0.0.1:11434/api/tags    # what the provider actually serves
curl http://127.0.0.1:11434/api/ps      # what is in memory right now
skyhook serve                           # GUI → Pipeline → the LLM chip and Load model
```

The id in `/api/tags` and the `@quantisation` suffix LM Studio accepts are not always
the same string; use an id the listing shows.

## Ollama is not found, or will not start

**Symptom** — `Ollama is not installed or not on PATH — set tagging.ollama.exePath…`,
or `Ollama did not answer at … within 20s of starting …`.

**Cause** — Skyhook starts `ollama serve` on demand, from `tagging.ollama.exePath`, a
known install location (`%LOCALAPPDATA%\Programs\Ollama` on Windows,
`/Applications/Ollama.app` on macOS, `/usr/local/bin` on Linux) or PATH. A missing
binary and a server that dies on its own look the same from here: check the
executable, then run the server by hand to see its own error.

**Commands**

```bash
ollama --version                        # is it installed, and on PATH?
ollama serve                            # start it yourself; watch what it prints
```

`tagging.ollama.autoStart: false` makes Skyhook report "unreachable" instead of
starting anything — use it when a supervisor owns the server.

## The model stays in memory after a task

**Symptom** — `ollama ps` still lists the model long after a pass finished, and the
GPU memory is still in use.

**Cause** — the preload asks for `tagging.ollama.keepAlive: -1`, which means "keep
it until something unloads it". A tagging request also refreshes Ollama's own
keep-alive, so a model can outlive the pass that loaded it.

**Fix** — press **Eject** on the Pipeline tab, run `skyhook tag --eject`, or set
`tagging.ollama.ejectAfterTask: true` so every pass releases its own model. By
hand: `POST /api/tagging/models/unload {}` on the API, or

```bash
curl -X POST http://127.0.0.1:11434/api/generate \
  -d '{"model":"llama3.1:8b","keep_alive":0}'
```

## The worker pauses by itself

**Symptom** — `[pause] the model may have unloaded. Check that ollama is still running.`

**Cause** — `Model unloaded` in the error text, or five consecutive batch failures. The
worker stops on purpose rather than marking the whole corpus failed.

**Command** — load the model again (`skyhook tag` preloads it, starting a local Ollama
if needed) and re-run the same command. It resumes from the marker table, so nothing
is re-tagged.

## Nothing is left in the queue, but URLs clearly have no tags

**Symptom** — `skyhook tag` reports a remaining count of 0 while the corpus is visibly
untagged.

**Cause** — the queue selects by the `local_url_tagged_by` marker, not by the presence of
tags. Before v0.4.2 the worker marked a whole batch even when the model answered only
part of it, so those URLs carry a marker and zero tags.

**Command**

```bash
skyhook tag --requeue-untagged
```

That select re-reads URLs with no `local_url_tags` rows even though the marker says the
model saw them, and skips junk when `local_url_quality` is present. Markers are never
deleted, so resume history survives.

It converges: a URL the model answers with no surviving tag is marked `<source>:no-tags`
and left out of later requeues, so the remaining count reaches zero instead of re-buying
the same tail every pass. When the reason was the prompt or the vocabulary, put exactly
those rows back:

```bash
skyhook tag --reask-no-tags
```

## Failed batches are never retried

**Symptom** — the status payload reports failed rows that a normal run never picks up.

**Cause** — a failed batch writes `<source>:failed`, and the ordinary queue excludes
both the base source and the `:failed` variant. Before v0.4.2 nothing re-selected them.
A gap task's source is `task:<key>`, so its failures land as `task:<key>:failed`;
`--retry-failed` selects every `:failed` marker, whichever pass wrote it.

**Command**

```bash
skyhook tag --retry-failed                        # every outstanding failure, retried by the base pass
skyhook tag --task fill-category --retry-failed    # that task's failures, retried by the task itself
```

Any successful answer deletes the row's `:failed` markers, so the count — and the GUI's
**Retry N failed** card — goes down. With no `--task` a gap task's failure is retried by
the base pass, which is a full tagging pass; name the task when the gap prompt is what
should run again.

## An upload is rejected by the database

**Symptom** — `Upload error: … invalid input syntax`, or a CHECK constraint violation
from `url_attributes` / `url_quality`.

**Cause** — the local DB holds a value the target schema does not accept. v0.4.2 maps
every emitted value through `tagging.enums` before sending, so this is only reachable
when the enum table and the target schema disagree.

**Commands**

```bash
skyhook upload --dry-run          # which values would be dropped, writing nothing
node --test test/enums.test.mjs   # the hardware-free reproduction
```

If the table is right and the target is wrong, narrow `tagging.enums.values` in
`skyhook.config.json`: the mapper then drops the value and counts it instead of sending
it.

## An upload says it sent N rows but the target has fewer

**Symptom** — the log reports `… tags uploaded (K skipped: slug not in the target
vocabulary)`.

**Cause** — the local tag list and the target `tags` table disagree. Skyhook never
invents a tag on the far side; it drops the row and counts it.

**Command** — reconcile the vocabularies, then re-run `skyhook upload`. The expected
upload count is `local_url_tags` joined to the target `tags`, never the raw local row
count.

## A pipeline card starts, and its log says a module cannot be found

**Symptom** — *Retry failed URLs* or *Tag URLs with no tags* appears to do nothing: the
toast says the job exited, the dock opens on its log, and the whole of it is
`Error: Cannot find module '…\Skyhook\app\bin\skyhook.js'` with `code: 'MODULE_NOT_FOUND'`.

**Cause** — the installed app's `app\` directory has no `bin\`. Every built-in pipeline job
is spawned as `<package>/bin/skyhook.js` (`src/interfaces/pipeline.js`, `PACKAGE_ROOT`), so
an installer staged without that tree ships an app whose job buttons cannot start —
in-process cards (*Start tagging*, curation, upload) still work, which is what makes it
look like one button is broken rather than the install. `scripts/stage-desktop-app.mjs`
now lists `bin` in `APP_TREES` and refuses to finish when the copy lacks it.

**Command** — `npm run desktop:dist` from a tree whose staging list includes `bin`, then
reinstall. A one-off repair on an existing install copies the repository's `bin\` into
`%LOCALAPPDATA%\Skyhook\app\bin\`; the next update replaces `app\` and the fix has to come
from the installer. Any job log can be read without Explorer through the dock's **Copy**
button, which puts the whole file on the clipboard.

## A seeder run is killed after half an hour, or never stops

**Symptom** — a seeder's log ends with `── stalled: no output for 30m — killing ──`, and its
result reads `stalled (no output for 30m)`; or a run keeps going hours past the point where a
site that stopped answering should have been abandoned.

**Cause** — two watchdogs in `src/engine/seeder-engine.js`: `stallTimeoutMs` (`:59`) kills a
child that has printed nothing for 30 minutes, and `maxDurationMs` (`:60`) caps the whole run,
at `0` — no cap — by default. A seeder waiting on a slow origin or a solver past the stall
window is killed rather than left hanging, so the kill in the log is the engine working.

**Command** — both are read per run from the environment, so no restart is needed:

```bash
SKYHOOK_STALL_TIMEOUT_MS=5400000 skyhook run <seeder>   # 90 min of silence before a kill
SKYHOOK_MAX_DURATION_MS=7200000 skyhook run <seeder>    # hard stop after 2 h either way
```

Leave them unset for the defaults — and never set either to an empty string: `Number("")` is
`0`, which kills the child on its first quiet tick.
