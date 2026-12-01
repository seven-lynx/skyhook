# Desktop app

Status: **guide** — the Windows application: install it, find its data, read the menu, let it
update itself. Building it is [deployment.md](deployment.md#desktop-shell-development).

The desktop app is a Tauri (WebView2) window around the same server every other Skyhook surface
talks to. It ships its own `node.exe`, so the machine you install it on needs no Node, no npm and no
systemd — and `skyhook` on the command line keeps working exactly as before if you have it.

## Install

1. Download `Skyhook_<version>_x64-setup.exe` from the
   [releases page](https://github.com/seven-lynx/skyhook/releases).
2. Run it. Windows says *Windows protected your PC* because the installer is not yet Authenticode
   signed: **More info** → **Run anyway**. The app still only ever runs the runtime it shipped.
   Signing is not in place yet, so the confirmation above is expected for now. The free
   [SignPath Foundation](https://signpath.org/) application and its current status are recorded in
   [CODE_SIGNING.md](../CODE_SIGNING.md); once it is granted, this page carries the required line
   *Free code signing provided by SignPath.io, certificate by SignPath Foundation.*
3. The installer is per-user by default, so it needs no administrator rights and uninstalls from
   *Settings → Apps*.

The app is Windows 10/11 x64 only. Everywhere else, `skyhook serve` plus a browser — or
`skyhook app` for a browser app-mode window with no extra dependency — is the same dashboard.

## First run

The window opens on the dashboard of a server the app started for you. That server binds a free
port on `127.0.0.1` only, and the window is pinned to that origin: a base URL left in
`localStorage` by a browser session cannot redirect it anywhere else.

The first screen is the same one `skyhook init` produces — seeders, schedules, staged results,
pipeline. Nothing about the app changes what a seeder, a category or a tag means.

One identity, not two: the window's own title bar carries the name and the icon, so the console's
command bar drops its brand block inside the app. The same page in a browser still shows it, and the
API endpoint remains in the status bar (`#statusEndpoint`) either way.

## Where the data lives

State lives under the app's own data directory, **not** beside the installer and **not** in the
folder you launched it from:

```
%APPDATA%\com.sevenlynx.skyhook\
  skyhook.config.json        your config, if you put one here
  .skyhook\staged\           staged JSONL, one file per source
  .skyhook\logs\             run logs
  .skyhook\settings.json     runtime toggles written by the GUI
  updates.json               {"checkOnLaunch": true|false}
  update.status.json         the last update attempt: phase, from, to, at, message
```

*File → Open data folder* in the menu opens that directory in Explorer, and *Open latest log* opens
the newest run log. Merge or copy a `skyhook.config.json` into that directory and restart the app to
change static config — the same file, and the same defaults, as a command-line install.

A pipeline card is a job, not in-page work: it spawns the app's own `bin/skyhook.js` from
`%LOCALAPPDATA%\Skyhook\app`, so it reads and writes this same data directory and its output
lands in `.skyhook\logs\<job>.log`. The dock tails that file, and **Copy** in the dock — or on
the log page — puts the whole thing on the clipboard as text.

## The menu and the tray

The window's menu bar is grouped by what each item is for. The tray icon carries a short list of
its own, because a tray popup opens one level deep.

**File**

| Item | What it does |
|---|---|
| New seeder… | Opens the New-seeder dialog on the Seeders page (`Ctrl+N`) |
| Open data folder | Explorer at `%APPDATA%\com.sevenlynx.skyhook` |
| Open logs folder | Explorer at `.skyhook\logs\` |
| Open latest log | The newest file under `.skyhook\logs\` |
| Exit | Kills the server child, then exits (`Ctrl+Q`) |

**View**

The six sections the rail shows, in the order it shows them — each one sets the same hash a click in
the console sets, so there is one list of sections and it lives in the renderer.

| Item | What it does |
|---|---|
| Dashboard, Seeders, Pipeline, Stats, Curation, Activity log | `Ctrl+1` … `Ctrl+6`; *Activity log* opens the log dock |
| Reload window | Reloads the page against the running server (`Ctrl+R`) |
| Fullscreen | Toggles the window (`F11`) |

**Run**

| Item | What it does |
|---|---|
| Run due now | Starts every seeder whose cadence is due, through `/api/due` → `/api/run` |
| Run all scheduled seeders | Every seeder with a cadence set, not only what is due now (`Ctrl+Shift+R`) |
| Stop all running jobs | The stop the console's own button performs (`/api/stop`) |

**Data**

The pipeline page's verbs, without opening the page. Pruning and clearing are missing on purpose:
they delete rows, and a confirm belongs in the page that can ask.

| Item | What it does |
|---|---|
| Push staged to database | `/api/push` — writes the staged rows through the configured storage |
| Tag staged with LLM | `/api/pipeline/tag` — the Pipeline page's *Start tagging*, in a job |
| Retry failed URLs | `tag --retry-failed` — the rows a failed batch stranded |
| Open staged folder | Explorer at `.skyhook\staged` |
| Open trash folder | Explorer at `.skyhook\trash` — what a soft prune moved |

**Settings**

| Item | What it does |
|---|---|
| Start with Windows | A per-user `Run` entry — not a service. The mark is read back from Windows |
| Check for updates automatically | Whether the launch check runs. Off means the app makes no update request at all |
| Check for updates now | Asks once, whatever the toggle says, and offers what it finds — *Update now* or *Later* |
| Open Settings… | Sends the window to its own Settings page (`Ctrl+,`) — the same page the rail opens |

**Help**

| Item | What it does |
|---|---|
| Documentation | Opens `docs/README.md` in the repository |
| Keyboard shortcuts | The list of the console's keys and the menu's accelerators, over the window |
| Release notes | Opens the repository's releases page |
| Report an issue | Opens the repository's issue list |
| About Skyhook | The shell's name, version and licence, in the native dialog |

The tray icon carries *Show Skyhook*, *Open dashboard*, *Activity log*, *Run due now*, *Stop all
running jobs*, *Open latest log*, *Start with Windows* and *Exit*. A left click raises the window and
the right button opens the menu. It is deliberately not the app menu: the update toggles belong to a
window you have open.

While the app runs it is also the scheduler: the sidecar asks its own server what is due once a
minute and starts it. There is no Windows scheduled task and no systemd unit. Closing the window
leaves no `skyhook-sidecar` behind and no port bound; the next launch takes the session lock again.

## Updates

The app checks
`https://github.com/seven-lynx/skyhook/releases/latest/download/latest.json` once per launch —
after the window is up, so a download never delays the dashboard.

- **Signature.** The download is verified against the minisign public key compiled into the app,
  and the signature must carry the version it was signed for. A tampered or wrongly-numbered
  artifact is refused before the installer sees it.
- **Install.** The mode is `passive`: Windows runs the installer unattended and restarts the app.
  Clicking *Check for updates now* is not what starts it — the window that opens asks, and *Update
  now* is the answer; the launch check goes straight there, because the toggle already answered for
  it. Windows quits the app to install, and the app kills its server child first, so no
  `.app-session.lock` is left held by an orphan.
- **The toggle.** *Check for updates automatically* writes `updates.json` next to the data. Turn it
  off on an air-gapped box: no request is made, and *Check for updates now* stays available when you
  do want one.
- **Where it is written down.** Every step lands in `update.status.json` beside that file — one of
  `checking`, `available`, `up-to-date`, `downloading`, `installing`, `failed`, `half-install`, with
  both versions, a timestamp and the message. A release build has no console to print to, and Windows
  ends the app the moment the installer starts, so `installing` is written *before* the hand-over: it
  is the line that proves an update left, and the next launch's `up-to-date` is what proves it
  arrived.
- **A half-install.** An installer whose copy half-failed leaves the new `skyhook.exe` running the
  older dashboard, and neither *About* nor `up-to-date` can tell — both read the shell. The stager
  stamps the version of the app tree it packaged into `app\SIDECAR-RUNTIME.json`, the shell compares
  it with its own at launch, and a mismatch is recorded as `half-install` and said in the window below
  before the app carries on. It is a report, not a repair: run the current installer from the release
  page and both halves are replaced.
- **What the window says.** The launch check stays quiet — it leaves the file and nothing else.
  *Check for updates now* answers in a small window of its own: up to date, the version it found, or
  the error the channel gave. The version it found comes with two buttons — *Update now* downloads,
  verifies and restarts on it, *Later* closes the window and leaves `available` in the record — so
  asking installs nothing by itself. *Open data folder* opens the directory holding the record.

Uninstalling does not delete `%APPDATA%\com.sevenlynx.skyhook`: staged results, logs and your
config survive a reinstall. Delete that directory to start over.
