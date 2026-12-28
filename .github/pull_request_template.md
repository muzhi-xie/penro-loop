<!-- For community contributions, please open this pull request against `ai-preview`, not `main`. (Maintainer promotion PRs from `ai-preview` to `main` are the exception.) Community contributions land on `ai-preview` first and are promoted to `main` after they have soaked. -->

## What and why

<!-- One fix, one behavior change, or one host adapter per PR. Describe the user-visible problem and the root cause. -->

## Checklist

- [ ] The base branch is `ai-preview` (community contributions).
- [ ] `npm run verify:all` passes (including the publication audit with `0` hits).
- [ ] A bug fix comes with a deterministic offline regression test.
- [ ] No secrets, local paths, or internal planning files are committed.
- [ ] Any change to the frozen `paper-v1` preset, the public host interface in `src/spi.ts`, or the archive format was discussed with the maintainers before implementation (or this PR makes no such change).
