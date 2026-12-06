# CI on Jon's fork

This runbook applies only to `justfinethanku/t3code`.

Upstream's workflows ask for Blacksmith runners, which the fork does not have. Such a job stays queued until GitHub cancels it about a day later, and its pull request reads `UNSTABLE` instead of `CLEAN` throughout. The fork switches those workflows off in its GitHub Actions settings and keeps the files as upstream wrote them (FLEET-1939, 2026-11-30).

**Format, lint, and typecheck run in [fork-check.yml](../../.github/workflows/fork-check.yml)** on the standard GitHub-hosted `ubuntu-24.04` runner (FLEET-1960). Checked on 2026-12-01 against the live [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) page and the [runners reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners): standard runners are free and unlimited on a public repository, and `ubuntu-24.04` is in that table (4 vCPU, 16 GB). Larger runners are billed even when the repository is public, so this workflow does not use them. The repository was public when this was checked. The job runs only when `github.repository` is `justfinethanku/t3code`.

A pull request that fails that check does not read `CLEAN`. The housekeeping workflows that stay on still have to pass. This check does not run tests. Prove those locally with `vp run check:changed` and the tests the change affects before merging.

The setup action caches the pnpm store. Cache past the included 10 GB per repository is billed, and this workflow uploads no artifacts, so leave the cache as that action already configures it.

## Fork check

| File                               | When it runs                | Runner         |
| ---------------------------------- | --------------------------- | -------------- |
| `.github/workflows/fork-check.yml` | every PR and push to `main` | `ubuntu-24.04` |

`vp check` is format and lint. `vp run typecheck` is the typecheck. The checkout skips `.repos/`, the same way upstream CI does.

`node scripts/fork-comment-ratchet.ts` caps non-directive comments in the fork's own files, listed in `.comment-ratchet.json` (a number, or `[comments, lines]`). Files that are not listed are not checked, so upstream's comments never fail it. Add a new fork file there with `0`. After an upstream merge changes a listed file's count, edit its entry; after deleting comments, run the script with `--tighten`.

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
- Pointing `runs-on` in upstream's files at a GitHub-hosted runner would conflict on rebase. `ci.yml` changed in 41 upstream commits between 2026-10-01 and 2026-11-30. `fork-check.yml` is a new file, so a rebase leaves it in place.

## After a rebase onto upstream

A workflow upstream adds or renames arrives switched on. If a check stays queued, find its workflow and switch it off. Leave `fork-check.yml` switched on. If upstream adds a file with that same name, the rebase conflicts; keep this fork's copy, including the repository guard.

```bash
gh run list -R justfinethanku/t3code --status queued
gh workflow disable <file> -R justfinethanku/t3code
```

Switching a workflow off leaves its earlier runs queued on their commits. A cancelled run also keeps a pull request from reading `CLEAN`, so push a new commit to that branch.
