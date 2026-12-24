---
bump: minor
---
`mint check`, run by the reusable `version.yml`: fails when `deno.json`, `jsr.json` and `package.json` disagree on the version, or when `CHANGELOG.md` has no entry for it. Callers must move `ref` together with `uses:`
