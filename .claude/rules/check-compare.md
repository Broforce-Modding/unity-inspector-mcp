---
paths:
  - "lib/compare.js"
  - "lib/compare/**"
  - "lib/check/format/check-file.js"
  - "lib/check/run-file.js"
  - "lib/check/runner.js"
---

# Check comparisons

- A change to a compare report's or `compare.json`'s keys changes `docs/checks.md` in the same change.
- Decode a clip frame by frame through `clipFrames()`, one frame of each side in flight; never hold it whole.
- `outputName()` and `countedTry()` (`lib/check/run-file.js`) are the one derivation of an output's name and the one pick of a take's counted try.
- `expect` maps object references only against another take, through the same `identityValues()` as a pair.
- `expect` reads `where` as a list of conditions, each tested by `meets()`: a new condition form changes the validator and `meets()`, never the readers.
- A step form whose reply holds declared reads joins `declaresReads()` (`lib/compare/unread.js`), and a change to how `ReadPath` writes a throw or `!absent` changes that file with it.
- Recognize a saved engine id, absolute frame or unjudged value only by its producer (`lib/compare/producers.js`, each `PRODUCED_FIELDS` entry backed by the code writing that field), never by its value or name.
- `CALLER_RE` in `expect.js` accepts every name `ReadPath.CallerFrame` writes: a change to either changes the other, the refusal's wording and `docs/checks.md` with it.
- `expectProblems()` refuses an item mixing frame units (`frameUnit()`): a new frame read gets its unit there, and the refusal's wording changes with `docs/checks.md`.
- Rows, events and values don't depend on the machine a take ran on: let the host refuse only a `differ` pair.
