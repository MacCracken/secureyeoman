# Getting started with yeo-cy-test

## Build

```sh
cyrius deps                              # resolve dependencies
cyrius build src/main.cyr build/yeo-cy-test    # compile
cyrius test                              # run [build].test + tests/*.tcyr
```

## Layout

- `src/main.cyr` — entry point and routes. [`state.md`](../development/state.md) lists the other modules.
- `src/test.cyr` — checks of the libraries this uses, run with `cyrius run src/test.cyr`.
- `tests/<module>.tcyr` — the tests of a module (`cyrius test` finds them all).
- `tests/verify.py`, `tests/ui_check.mjs` — the running server, and the frontend against it.
- `tests/yeo-cy-test.{tcyr,bcyr,fcyr}` — stubs of the scaffold.

## Adding a feature

1. Edit `src/main.cyr` (or add a new module and `include` it).
2. Add a test case to the module's `.tcyr`, or a scenario to `tests/verify.py`.
3. Run `tests/run.sh`.
4. Bump `VERSION` and add a CHANGELOG entry before tagging.

See [`../adr/template.md`](../adr/template.md) when a non-trivial design choice deserves an ADR.
