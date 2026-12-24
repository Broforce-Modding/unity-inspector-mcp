---
paths:
  - "/index.js"
  - "lib/log-delta.js"
  - "test/read-log.test.js"
  - "test/placed-instance.test.js"
---

# Log files

- r2modman profile names are arbitrary: glob `<profiles>/*/UMM/Core/Log.txt`, never hardcode a name.
- UMM's `Logger` writes each line to the console at once, which Unity copies into the player log, but to its own file only in batches every 0.5s of game time, never at time scale 0 short of 100 lines and never again once a write fails; Unity's own output reaches the player log, and `Log.txt` only as Utility Mod's `[Unity]` lines. Steam's Windows build has `usePlayerLog` off by default, so unless a launched copy has it turned on it writes no player log, natively or under Proton, and `Log.txt` is the only copy of either.
- On Linux Unity truncates the player log in place on a new run unless the launcher removed it first, so an unchanged `dev`+`ino` does not prove the same run: `sameLogRun()` also checks the game's start time and the 256 bytes before the read position.
- Never read a whole log into memory: tail it with `linesBackward()` or stream it.
- `LOG_TYPE_LINE` (`lib/log-delta.js`) matches the line the mod's `OnUnityLog()` writes: change both together.
