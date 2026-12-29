---
paths:
  - "lib/script-library.js"
  - "lib/clip-recording.js"
  - "lib/clip-recorder.cs"
  - "lib/live-claim.cs"
  - "test/script-library.test.js"
  - "test/run-test-script.test.js"
  - "lib/includes/OpaqueOrder.cs"
  - "lib/scene-crop.cs"
---

# C# Script System (Node.js side)

## Test scripts

- Nothing that runs before the steps may read an `execute_script` step's `args`, which a saved placeholder fills only at the step's turn; `prepareClip()` never reads a record step's params.
- Set the reply's `refused: true` only on a refusal before step 1 that no retry or restart on the same builds changes.
- Record a failure's cause the check runner reads (`connectionLost`, `holdLost`, `mainThreadAnswered`) on `causes`, which every return carries, never on one reply.
- A step key whose values take placeholders joins `FILLED_KEYS` (`lib/script-library.js`); `cond` never joins it. Its check skips each value `pending(value)` holds and runs again, filled, at the step's turn.
- A change to how a step's `save` value is stored changes `takeValues()` (`lib/compare/results.js`) with it.
- A held wait (a held `until` or `wait_for_game` step or a held clip recording) ends only on its frame bound, a failed advance, a cancel, the game's end or a main thread that stopped answering, never on a wall-clock deadline; any other failed command of such a step is retried.
- **A conditioned plan outside a record** (`runStep()`): its `PlanRunner` ticks only in `PlanRunnerHost.State`, once per `Time.frameCount`, read as the step arms, starting the plan, and by `Lockstep.HoldWhen` at each advanced frame's end, never in a callback of the host's. Its includes are `PlanRunner` plus `conditionIncludes()` over its conditions, or for a `goTo` its driver's, which keeps the members of `PlanRunner` the host calls, never `RECORDER_INCLUDES`; its `Unload()` calls `Release()`, and its advance is capped at `planBound()` frames.
- **The bro selection**: at a run's start, at its end and in `shutdownServer()`, take the level seed's hold out before putting the recorded selection back. Record between the start's undo and `LevelSeed.Hold()`. Never overwrite a filled record slot, and clear it only once every recorded name was found.
- **A server stop or a stuck game mid-run**: send every command of a run through `runTestScript()`'s own client, and put every claim a recording takes on the run's `claims`.

## Held frames

- **The opaque order** (`OpaqueOrder`, `lib/includes/OpaqueOrder.cs`) ranks for `SceneCrop`'s renders and for held frames: never drop one of Unity's keys or put another ahead of it, and key a run-time material on its whole instance id.
- **The held-frame hook**: while a run that can capture an image holds the game (a clip run, or a `hold` run with a `take_screenshot` step), the resident ranks the opaque-queue renderers of every camera that renders, render-texture cameras included, and puts their orders back once that camera has rendered. A render that ranks its own cameras counts itself in `OpaqueOrder.Drawing()` while it runs, as `SceneCrop`'s does. Collect the renderers once per frame, and again for each render that starts while the game waits at a frame's end, never per camera.
- **The gate**: `runTestScript()` decides from the derived steps whether the run captures, and opens the gate once lockstep holds the game and the clip refusals passed; a held run that captures nothing sends no gate command. It closes the gate before lockstep's `end` on every path but a game gone or stuck; `shutdownServer()` closes it for a held run still going. The hook ranks only while the lockstep the gate opened under still steps.
- `OPAQUE_ORDER_RESIDENT_SLOT` (`script-include.js`) is `OpaqueOrder.ResidentSlot`: change both together. Keep the slot's `{SourceHash, type, preCull, postRender}` layout, through which a copy of another hash takes the resident's callbacks out.

## Clip recording

- Put every clip refusal that reads only the steps in `recordProblems()`.
- **The clock**: the recorder restores everything it holds or reseeds, the clock settings (the capture rate only while it still reads the run's rate) and every random source, on finish, on a failure, in `Unload()` and in `OnDestroy`.
- **Lockstep**: a clip run holds the game from one `begin` before step 1 to its last record step, which sends `run`, never `end`, after its recorder's unload; a run naming a `frameRate` never sends `run`. Nothing sends `run` earlier, and a record that fails keeps the hold for the records after it. Keep `keepAliveMs` under the mod's 120 s lockstep idle limit.
- **The frame rate**: set a named `frameRate` with one `execute_code` after `begin` and read it back. Check a held run's rate only from the run clock's let-go reply, sending no read of its own: lockstep's `begin` reply reports 30 whatever the rate, `advance` reports none and `end` the rate it restored. Count every span of game time a held run turns into frames at `hold.rate`, never `LOCKSTEP_FPS`. Keep `MAX_FRAME_RATE` and the C# rate checks at or below 512, the held clock's steps a second: above it `HeldSeconds` gives some frames a zero `unscaledDeltaTime`.
- **The run clock**: a run lockstep holds, but not a direct `simulate_input` plan (`direct`), which installs nothing of the level seed, turns on its real clock (`LevelSeed.HoldRunClock` through `installLevelSeed()`) before step 1, after the level seed's own install, and lets it go through `letRunClockGo()` before each lockstep `run` that releases it and before the order gate closes, on every path but a game gone or stuck; `shutdownServer()` lets it go for a run still going.
- **A step form that runs only held** joins the `held` test in `checkCommand()` (`lib/check/command.js`).
- **The wait**: compile nothing per frame, and wake each advance on the call's cancel and on the target's liveness.
- **After a record** that is not the run's last, or after any record under `hold`, the next step starts on the frame `Status` first read `done`.
- **The claim**: a recording takes the `lib/live-claim.cs` slot before it holds the clock or removes any leftover; a refused run unloads and removes nothing of the holder's.
- **One cleanup** per record: every outcome, failure and cancel included, ends in one `finally` that, while the game answers, takes the lease, unloads the recorder, removes the game-side run folder and releases the claim. The server's temporary frames folder and the `.part` file go on every path, a killed encode included. A record that fails removes every file it wrote into the `clip` folder, never an earlier record's; a sidecar or still finding fails the step but keeps them.
- **The encode** stays H.264 at `-qp 1`, never 0, with `-bf 0`, tagged BT.601, never untagged. Its only bound is `encodeStallMs` with neither the raw frames it takes in on stdin nor its `-progress` frame count advancing.
- **Files** come to the server for every target, local included, each written as `.part` and renamed, the frames file appended in segments to a temporary file, never held in memory.
- **Stills** never change the clip: take each still frame in the recorder's end of frame after the clip frame and before the clock moves on, each render in its own `TieBreak` move and put-back. `MAX_RAW_BYTES` counts the full still, never the crop.
