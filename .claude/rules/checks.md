---
paths:
  - "lib/check/**"
  - "lib/includes/LoadedBuilds.cs"
---

# Check runner

## The runner

- Run every runner handler through `judge()`.
- A play's sides come from `playSides()` (`format/check-file.js`); never read a play's `on` or `notOn` directly.
- Run one `afterStop` per recorded launch, a launch whose call failed included, and only once a game that may still run is stopped or the run's last stop has failed.
- Pass `cancellable: false` to every call the run's end makes.
- Pass `labelsMeta()` as the `meta` of every `launch_game` and `stop_game` call.
- Start every game server with `startGameServer({ uncutReplies: true, keepInstance: true })`.
- A run runs from its code copy (`copyServerCode()`): find every server file it reads by the module's own location, and keep each file the runner or the run's servers read at run time under one of `CODE_COPY_PATHS`.
- Start no play on a launch until `launch_game` has answered success.
- Reserve a launch's `n` before the launch call's first await.
- Copy every file a run keeps out of an instance and its server before that instance's `stop_game { remove: true }` and the server's end.
- Write every file a try's reply names into the try's folder as its step ends, and check it in `tryOutputs()`: the game's folder can lose it before the play ends.
- Send `stop_game { remove: true }` only from `removeInstance()`, and take a launch out of `instance.uncopied` only once all its logs are copied or no game ran for it.
- Ask `skipLaunch()` before stopping, removing or launching for a play not yet tried, a chain's `quit` and `kill` aside. Keep its row filter the same as the next-play search's.
- Every change that can open a queue to a waiting instance wakes it through `changed()`, never a timed poll.
- An instance's launch words are the check's `launch` words (`comp.words`), never the `--build-set` the runner adds.
- Inside a chain (`chainStart()`, `format/check-file.js`) only a play's `start` launches the game: a failure goes back to the chain's first play on a new instance, never to a restart in place.
- Read the patch digest (`PATCH_DIGEST_CODE`) only inside the launch's loaded-builds read and the pre-play object-table read, never in an `execute_code` of its own.

## Proof of loaded builds

- Read the `*.mod.json` manifests from the composition entry's `folder`, never the receipt's `path`.

## The format

- `validateFramesTsv()` and `validateEventsTsv()` (`format/frames.js`) hold the format's column lists: change them with the recorder's `frames.tsv` and `events.tsv`.
