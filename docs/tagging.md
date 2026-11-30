# LLM Tagging

Status: **reference** — providers, the prompt and vocabulary files, and the gap-filling tasks. The
defaults it quotes come from `src/config.js`.

Optional classification stage: run each discovered item through a local or remote
model to assign a **category / subcategory** and **controlled tags**.

## Platform selection

In the Settings page (GUI) or via `POST /api/settings { taggingPlatform }`, choose
your active LLM platform from the list of providers configured in
`skyhook.config.json`. Skyhook uses the active platform for model detection, model
loading, and tagging. The selection persists in `.skyhook/settings.json` across restarts.

**The shipped default is Ollama.** `tagging.providers` names it first
(`src/config.js`), and the first provider is the active platform until the settings
file says otherwise — so an install with no `skyhook.config.json` at all tags
through Ollama. LM Studio is still supported: name it in your own list and it keeps
its full native-API model management.

## Providers & model detection

Configure a list of providers; Skyhook probes the active platform and shows every
available model. For Ollama, `GET /api/tags` lists what is **downloaded** and
`GET /api/ps` says which of those is **in memory**, so the list marks the loaded one.
For LM Studio, the **native REST API** (`GET /api/v1/models`) returns all
**downloaded** models (not just the one loaded into memory), including each model's
loaded state and instance id.

| Provider | How it's detected |
|---|---|
| Ollama (default) | `GET http://127.0.0.1:11434/api/tags`, with `/api/ps` supplying the loaded state |
| LM Studio | Native REST: `GET http://localhost:1234/api/v1/models` (all downloaded models, with `loaded_instances`) |
| llama.cpp / vLLM | OpenAI-compatible `/v1/models` on a configurable base URL |
| OpenAI / Anthropic / Groq / OpenRouter / Mistral | OpenAI-compatible, only if the API key is set |

When model detection fails (e.g. the platform is not running), the error is
returned alongside the models list and surfaced in the GUI as a hint.

## Config

The shipped defaults (`src/config.js` `DEFAULTS`), which an install without a
`skyhook.config.json` gets:

```yaml
tagging:
  enabled: false                       # `true` opts the pipeline into LLM tagging
  providers:
    - { id: ollama,   baseUrl: "http://127.0.0.1:11434" }
    - { id: lmstudio, baseUrl: "http://127.0.0.1:1234/v1" }
  model: null                          # set it: `skyhook tag` refuses without one
  ollama:
    autoStart: true                    # start a local `ollama serve` on demand
    exePath: null                      # only when it is not on PATH / a known location
    startTimeoutMs: 20000              # how long a start may take before the task fails
    keepAlive: -1                      # -1 = keep the preloaded model until unloaded
    ejectAfterTask: false              # unload the model when a pass finishes
  promptFile: "config/tagging-prompt.txt"
  vocabFile:  "config/tags.json"
```

A `providers` list in your config **replaces** the default list rather than adding
to it, so naming only LM Studio is how you keep only LM Studio.

## Ollama: started on demand, preloaded, and reported

A local Ollama is started when a **user-started** LLM task finds it down. The four
entry points are `skyhook tag`, the GUI **Load model** button, the pipeline's
**Start tagging** card, and `POST /api/tagging/run` — they all end in
`ensureModelLoaded` or `resolveTaggingModel` (`src/adapters/tagging/index.js`),
which call `ensureOllamaRunning` (`src/adapters/tagging/ollama.js`).

1. `GET /api/version` is the readiness probe; if it answers, nothing is started.
2. Otherwise Skyhook spawns `ollama serve` — from `tagging.ollama.exePath`, a known
   install location, or PATH via `where.exe` / `which` — detached, with its output
   discarded, and **leaves it running** for the next task.
3. Once `/api/version` answers (within `startTimeoutMs`), the configured
   `tagging.model` is preloaded with `POST /api/generate { model, keep_alive,
   stream: false }` and **no prompt**: that loads the model without generating.
   `keep_alive: -1` keeps it loaded until something unloads it.

Two limits are deliberate:

- **A model that is not pulled is refused**, naming the command: `model "x" is not
  available in Ollama — pull it first: ollama pull x`. Skyhook never starts a
  multi-gigabyte download behind a request somebody is waiting on.
- **Only a loopback base URL is ever started.** A Pi pointed at the PC's Ollama
  (`docs/multi-node.md`) probes it over HTTP and never spawns a local server.
  `tagging.ollama.autoStart: false` turns auto-start off for a loopback one too.

**Status.** `GET /api/tagging/models` returns a `status` object —
`{ provider, baseUrl, reachable, version, loaded, error }` — and the Pipeline tab
renders it as a chip next to the model list (`Ollama 0.12.1 · llama3.1:8b`,
`Ollama · no model loaded`, or `Ollama · offline`). It is a read-only probe: a page
load, a poll or a GET never starts a server.

## Ejecting a model

Nothing loads a model until you ask: `skyhook tag`, **Load model**, **Run task** and
`POST /api/tagging/run` are the only entry points, and none of them runs on its own.

Getting one *out* of memory is the other half. `keepAlive: -1` asks Ollama to hold
it until something says otherwise, so a model can outlive the task that loaded it.
Three ways to release it:

| Where | What |
|---|---|
| GUI | **Eject** beside **Load model** on the Pipeline tab — the picked model, or everything loaded when the dropdown is left on *Configured model*. Disabled while nothing is loaded. |
| CLI | `skyhook tag --eject` releases the model when the pass ends, success or failure. |
| Config | `tagging.ollama.ejectAfterTask: true` does that for every pass — the CLI and the pipeline's **Start tagging** card. Off by default. |

Under the hood: `POST /api/generate { model, keep_alive: 0, stream: false }` and no
`prompt` — `0` unloads now, the mirror image of the preload. The answer is
confirmed against `/api/ps`, so a model Ollama did not actually release is not
reported as gone. A model that is not loaded is `alreadyUnloaded`, not an error.
The route is `POST /api/tagging/models/unload { model?, provider? }`; with no
model it releases everything the provider reports loaded.

LM Studio releases the same way through its native API:
`POST /api/v1/models/unload { instance_id }` for each loaded instance. A plain
OpenAI-compatible endpoint loads and releases on its own, so an eject there
answers `unsupported` rather than pretending.

## Model load/unload (LM Studio)

LM Studio keeps its native-API lifecycle, unchanged: when a user selects a model and
clicks **Load model** (or runs a tagging task), Skyhook manages that model:

1. Queries the list of downloaded models to check current state.
2. If the requested model is **already loaded** → no action.
3. If a **different** model is loaded → unloads it first (avoids double instances).
4. Loads the target model via `POST /api/v1/models/load`.

This happens server-side before any tagging worker is launched, and `skyhook tag`
does the same before its first batch: the configured `tagging.model` is resolved
against what the provider lists. An id carrying a quantisation suffix
(`llama-3.1-8b@q4_k_m`) resolves on its base id — that is what `/v1/models`
lists — while the pass still sends the configured string. A model that is
downloaded but not loaded is loaded first; one the provider does not have at all
is refused with the ids it does have, before any GPU time is spent. An
unreachable provider is not a refusal: the first completion reports it.

The API is `POST /api/tagging/models/load { model, provider? }` and returns
`{ alreadyLoaded, loaded, loadTimeSeconds }` (`instanceId` too for LM Studio). For
Ollama it answers `{ alreadyLoaded }` or `{ loaded, loadTimeSeconds, loadedModels }`,
and a 502 carries the refusal — including the `ollama pull` command when the model
is not downloaded.

## Prompt

`config/tagging-prompt.txt` ships with a working template. Placeholders are
substituted before each call: `{title}`, `{description}`, `{url}`, `{categories}`,
`{tags}`. The model is asked to return JSON:

```json
{"category": "...", "subcategory": "...", "tags": ["..."]}
```

## Vocabulary

`config/tags.json` is the controlled tag list (optionally map tags → categories).
Seeded from `categories.json` by default.

## One pass, three tables

The canonical `skyhook tag` pass asks for **tags, attributes and quality in a single
response**, and writes all three from it:

| Table | What the canonical pass writes |
|---|---|
| `local_url_tags` | the topic tags, canonicalised against the vocabulary |
| `local_url_attributes` | audience_level, content_type, depth, tone, is_news |
| `local_url_quality` | url_type, quality_score, the nine boolean flags |

A task pass is narrower by design, but `fill-tags` writes the attributes and quality the
model returned in the same response when it returned them - so a tags pass does not cost
a second GPU hour for columns already in hand. `fill-attributes` and `fill-quality` exist
for the corpus that was tagged before that was true.

Practical consequence: to move a corpus forward, run the canonical pass over the rows you
want redone. Reach for a task only when you want **one** column re-read on URLs that
already have the others.

## The value contract: `tagging.enums`

Every value the model may emit is declared once, in `tagging.enums`
(`src/config.js` `DEFAULTS`; narrow it in `skyhook.config.json`):

```jsonc
"enums": {
  "values":    { "audience_level": […], "content_type": […], "depth": […], "tone": […], "url_type": […] },
  "aliases":   { "tone": { "formal": "serious" } },   // applied only when the raw value is not accepted
  "fallbacks": { "tone": ["neutral"], "content_type": "other" },
  "arrays":    ["tone"],                              // stored as a JSON array, always
  "booleans":  ["is_news", "is_parked", …]            // sent as true/false, never 0/1
}
```

Three things read it, which is the point:

1. the worker, when it validates a response before writing it;
2. `skyhook upload`, which maps every value through `src/adapters/tagging/enums.js` and
   **drops + counts** anything unmapped instead of letting the database reject the batch;
3. the task prompts, which quote the same words (a test fails if they drift).

`tone` is always an array locally - `["neutral"]` - whether the model produced a string
or an array, and whether the writer was the canonical pass or a task.

## Editing (GUI)

Open `skyhook serve` → **Pipeline → Tagging**: choose a platform in
**Settings**, then use **Detect models** to list all downloaded models → pick one →
load it → edit the **prompt** → edit the **tag list** → run a task. The chip beside
the model list says what the active provider has loaded right now.

## Programmatic

```js
import { detectModels, tag, ensureModelLoaded, ejectModels, ollamaStatus, loadText } from "skyhook";

const { models, errors } = await detectModels(cfg.tagging.providers);

// Starts a local Ollama when it is down, then preloads the model (Ollama) or
// loads it natively (LM Studio). A missing model answers { error }.
const loaded = await ensureModelLoaded(provider, chosenModel);
console.log(await ollamaStatus(provider)); // { reachable, version, loaded: [...] }

// Release it again — one model, or everything loaded with no id.
console.log(await ejectModels(provider, cfg.tagging.model)); // { ok, unloaded: [...] }

const tagged = await tag(rows, {
  provider: models[0],
  model: cfg.tagging.model,
  prompt: loadText(cfg.tagging.promptFile),
  vocab: JSON.parse(loadText(cfg.tagging.vocabFile)),
});
```

Tags are attached to each row as a `tags` array; persist them by mapping a
`"tags"` column in `schema.json`.

## Fill-missing-info tasks (targeted LLM passes)

When a URL is missing its category, subcategory, tags, content type, quality, or
attributes, you can run a **targeted task** that sends only the gap-filling prompt
to the LLM. Each task is config-driven and ships with a draft prompt you can edit.

### Task list (offline DB)

| Task key | Fills | Selects URLs where | Prompt file |
|---|---|---|---|
| `fill-category` | `urls.category_id` | `category_id IS NULL` | `config/prompts/fill-category.md` |
| `fill-subcategory` | `urls.subcategory_id` | `subcategory_id IS NULL` (category set) | `config/prompts/fill-subcategory.md` |
| `fill-tags` | `local_url_tags` | no rows in `local_url_tags` | `tagging.promptFile` (canonical) |
| `fill-content-type` | `local_url_attributes.content_type` | no attributes row, or `content_type IS NULL` | `config/prompts/fill-content-type.md` |
| `fill-quality` | `local_url_quality` (all fields) | no quality row, or `quality_score IS NULL` | `config/prompts/fill-quality.md` |
| `fill-attributes` | `local_url_attributes` (audience/depth/tone/is_news) | no attributes row, or `audience_level IS NULL` | `config/prompts/fill-attributes.md` |
| `fill-tags-sparse` | `local_url_tags` | fewer than `minTags` tags (default 3) | `tagging.promptFile` (canonical) |

**Recheck** tasks (`reprocess: true` — reprocess already-filled URLs):

| Task key | Rechecks | Selects URLs where |
|---|---|---|
| `recheck-category` | category | all eligible URLs |
| `recheck-subcategory` | subcategory | category already set |
| `recheck-tags` | tags | all eligible URLs |
| `recheck-content-type` | content type | all eligible URLs |
| `recheck-quality` | quality | all eligible URLs |
| `recheck-attributes` | attributes | all eligible URLs |
| `recheck-low-confidence-attributes` | attributes | existing fill has `confidence < 0.7` |
| `recheck-low-confidence-quality` | quality | existing fill has `confidence < 0.7` |

### Config

Add an optional `tagging.tasks` array to override the shipping defaults:

```yaml
tagging:
  tasks:
    - { key: "fill-category",  label: "Fill missing categories",
        promptFile: "config/prompts/fill-category.md",
        filterClause: "AND u.category_id IS NULL", target: "category",
        resumeSource: "task:fill-category" }
    - { key: "recheck-category", label: "Recheck all categories",
        promptFile: "config/prompts/fill-category.md",
        filterClause: "", target: "category",
        resumeSource: "task:recheck-category", reprocess: true }
    - { key: "fill-tags-sparse", label: "Add tags to URLs with few tags",
        target: "tags", resumeSource: "task:fill-tags-sparse", minTags: 3 }
```

Task fields: `key`, `label`, `promptFile` (with a `## System Prompt` section),
`filterClause` (a SQL `WHERE` fragment against `urls u`), `target`
(category / subcategory / tags / contentType / quality / attributes), and
`resumeSource` (an independent resume marker).

- `reprocess: true` skips the "already tagged by this run" exclusion, so the
  task re-runs every eligible URL (used by the `recheck-*` tasks).
- `minTags: N` (tags target only) selects URLs with fewer than `N` tags — set it
  in config, or override it from the GUI's "Min tags" input.

### Running a task

- **GUI** — Pipeline tab → **"Targeted LLM tasks"**: pick a **Task**, optionally
  pick a **Model** (detected from your configured providers; blank uses
  `tagging.model`), set **Min tags** for the sparse-tags task, then **Run**.
  Progress streams in the live-log drawer under a `task:<key>` tab. The
  **Tagging Gaps** cards show how many URLs are missing each kind of info, and each card is a
  shortcut to the task that closes it: the click opens a confirmation naming the task, the row count
  and the task's own one-line description, offering the same model list and asking for **Min tags**
  only where the task takes one. Confirming starts the same job the toolbar would.
- **CLI** — `skyhook tag --task fill-category [--model NAME] [--provider NAME] [--min-tags N] [--eject]`
- **Retrying its failures** — `skyhook tag --task <key> --retry-failed` re-runs only the
  rows that task failed on, with the task's own prompt. Without `--task`, `--retry-failed`
  picks those rows up too, but runs the base tagging pass on them.
- **API** — `GET /api/tagging/tasks` (task list), `GET /api/tagging/models`
  (installed models), `GET /api/tagging/missing` (counts),
  `POST /api/tagging/run { task, model?, provider?, minTags? }`, and
  `POST /api/tagging/models/unload { model?, provider? }` (eject).
### Prompt convention

Task prompts use the same `## System Prompt` section convention as
`config/tagging-prompt.txt`. Return JSON in the task-specific shape (see each
shipped prompt). The `{categories}` placeholder is substituted for the
subcategory-fill prompt.
