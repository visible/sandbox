# @sandbox-sdk/tuist

Tuist adapter for Sandbox SDK: Linux and macOS sandbox VMs through Tuist's
sandbox API.

## Install

```bash
bun add @sandbox-sdk/core @sandbox-sdk/tuist
```

## Use

```ts
import { withSandbox } from "@sandbox-sdk/core";
import { tuist } from "@sandbox-sdk/tuist";

await withSandbox(
  { adapter: tuist({ platform: "darwin", xcodeVersion: "26.1.1" }) },
  async (sandbox) => sandbox.process.shell("xcodebuild -version")
);
```

Pass `token` and `account`, or set `TUIST_TOKEN` and `TUIST_ACCOUNT`. The
token is an account token with the `account:sandboxes:write` scope. `url`
(or `TUIST_URL`) targets another Tuist server, such as a self-hosted one.

## macOS

`platform: "darwin"` boots a macOS VM. `xcodeVersion`, `osVersion` and
`repository` imply it. With `repository` (`owner/name`, connected to one of
the account's projects), the Mac boots from that repository's ready snapshot
with the default branch cloned and built. Linux is the default.

## Behavior

- Files go through Tuist's buffered exec: reads move 512 KiB per call as
  base64, so `fileStreaming` is `"buffered"`; writes up to 64 KiB go inline,
  larger ones through a presigned upload that the sandbox downloads with
  `curl`.
- `exec()` and `shell()` run through `/bin/bash -lc`, up to 10 minutes, with
  each stream capped at 1 MiB. Use `spawn()` for longer or larger output:
  it starts a detached command and streams stdout and stderr separately.
  `kill()` sends SIGTERM to the process group, then SIGKILL after five seconds.
- Create-time `env` is applied to every command, since Tuist has no sandbox
  environment (`environment: "separate"`). It rejects `TUIST_TOKEN`.
- `timeout` sets the sandbox lifetime (5 minutes to 24 hours, two hours by
  default); Tuist cancels its commands and pauses it when it ends.
- `id` attaches to an existing sandbox.
- `stop()` deletes the sandbox. `stop: "pause"` keeps it resumable, and
  `"detach"` leaves it running.

Ports and snapshots are not normalized. macOS ports are exposed through
`sandbox.raw.client.exposePort()` at members-only HTTPS URLs that viewers open
after signing in to Tuist in a browser; no header or token lets a program
request them, so `ports.expose()` would not be truthful. Pause, resume,
extend, archive, command stdin and uploads are on `sandbox.raw.client`.

## License

MIT
