# CI on Jon's fork

This runbook applies only to `justfinethanku/t3code`.

Upstream's workflows ask for Blacksmith runners, which the fork does not have. Such a job stays queued until GitHub cancels it about a day later, and its pull request reads `UNSTABLE` instead of `CLEAN` throughout. The fork switches those workflows off in its GitHub Actions settings and keeps the files as upstream wrote them (FLEET-1939, 2026-11-30).

**No check on the fork builds, lints, typechecks, or tests the code.** `CLEAN` only means the remaining checks did not fail. Prove a change locally with `vp run check:changed` and the tests it affects before merging it.

## Switched off

| File in `.github/workflows/`      | Would queue on               |
| --------------------------------- | ---------------------------- |
| `ci.yml`                          | every PR and push to `main`  |
| `mobile-fingerprint-check.yml`    | every PR                     |
| `desktop-macos-preview.yml`       | a PR label                   |
| `mobile-eas-preview.yml`          | a PR label                   |
| `mobile-eas-preview-fork.yml`     | a PR label                   |
| `relay-preview.yml`               | a PR label                   |
| `relay-preview-cleanup.yml`       | a PR label, schedule, manual |
| `web-preview.yml`                 | a PR label                   |
| `mobile-showcase-screenshots.yml` | manual                       |
| `windows-tests.yml`               | manual                       |

Other workflows stay on. Their Blacksmith jobs, if any, are skipped outside `pingdotgg/t3code` or wait on a workflow that is off.

Turn one back on with `gh workflow enable <file> -R justfinethanku/t3code`.

## Why not run them

- The Spark's runners cannot run this CI as written. They are ARM64 containers without `sudo`, several steps call `sudo apt-get`, and one job needs macOS. The fork is also public, so a self-hosted runner there is exposed to pull requests from strangers.
- Pointing `runs-on` at GitHub-hosted runners means editing upstream's files. `ci.yml` changed in 41 upstream commits between 2026-10-01 and 2026-11-30, so those edits would keep conflicting on rebase.

## After a rebase onto upstream

A workflow upstream adds or renames arrives switched on. If a check stays queued, find its workflow and switch it off:

```bash
gh run list -R justfinethanku/t3code --status queued
gh workflow disable <file> -R justfinethanku/t3code
```

Switching a workflow off leaves its earlier runs queued on their commits. A cancelled run also keeps a pull request from reading `CLEAN`, so push a new commit to that branch.
