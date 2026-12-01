# Code signing policy

Status: **not applied for** — the owner deferred the [SignPath Foundation](https://signpath.org/)
application on 2026-11-29, so nothing is under review. Releases are published unsigned and Windows
asks the user to confirm once (*More info* → *Run anyway*); [docs/desktop.md](docs/desktop.md) says
so at the download link. When the application is sent and later granted, this file and that page
carry the line the programme requires: *Free code signing provided by SignPath.io, certificate by
SignPath Foundation.*

## What is signed

One artifact, and only one: `Skyhook_<version>_x64-setup.exe`, the Windows x64 NSIS installer
produced by `tauri build`, published on
[GitHub Releases](https://github.com/seven-lynx/skyhook/releases).

Nothing else in the repository produces a binary. The CLI (`bin/skyhook.js`) and the web console
(`src/gui/`) run from source under `npm`; the `node.exe` the installer bundles is an unmodified
upstream Node release fetched from nodejs.org against a pinned sha256 in `desktop/sidecar.json`, and
it is **not** submitted for signing — the upstream project signs its own runtime.

## How it is built and signed

- **Official source of truth:** <https://github.com/seven-lynx/skyhook> (MIT, no dual licensing, no
  proprietary components).
- **Only CI builds are signed.** The `desktop` job in `.github/workflows/ci.yml` runs on
  `windows-latest`, on a pushed `v*` tag or a manual `workflow_dispatch`, and executes
  `npm run desktop:dist` — fetch the pinned runtime, `tauri build`, stage the app, write the release
  artifacts. A build from a maintainer's machine is never submitted.
- **Only GitHub-hosted runners.** Origin verification requires every job leading to a signing
  request to run on a GitHub-hosted agent.
- **The signing step, once the application is granted,** uploads the unsigned installer with
  `actions/upload-artifact` and submits it from the same workflow run through
  `signpath/github-action-submit-signing-request`, so SignPath can verify the binary came from this
  repository's CI. No such step exists yet: `.github/workflows/ci.yml` builds and publishes the
  unsigned installer; this bullet describes the step the application adds.
- **Ordering against the updater:** the app updates itself in place, and the updater validates a
  minisign signature over the installer's bytes. Authenticode is therefore applied **first** and the
  minisign signature taken from the signed file afterwards — signing in the other order invalidates
  the updater's `.sig` for every installed copy. Timestamps are always included, so a signature does
  not expire with its certificate.
- **The private key is held by SignPath** in its HSM. This project stores no signing key and cannot
  export one.

## Who approves

- **Author / approver:** [@seven-lynx](https://github.com/seven-lynx) — the repository owner, and the
  only person with commit access.
- **Review:** external pull requests are reviewed by the owner before merge; a release is cut only by
  pushing a `v*` tag from `main`.
- Single-maintainer project: author and reviewer are the same person, stated here rather than implied.

## Reporting a problem

If you believe a file signed for this project does not correspond to this repository's source, open
an issue at <https://github.com/seven-lynx/skyhook/issues> and report it to SignPath at
support@signpath.io. Anything signed under this policy is built from the commit named in the
Release's notes and the run that produced it is public in the repository's Actions tab.
