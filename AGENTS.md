# Repository Instructions

## Shared Maintainer Skills

Before Crabbox work, read [shared skill installation](.agents/skills/AGENTS.md).

## Source comments

Omit explanatory comments in hand-written source. Express intent through names and types. Use a regression test for behavior that callers depend on.

When removing comments, preserve legal and third-party notices, machine directives, required documentation tags, and text that an external tool reads. Preserve runtime strings, docstrings, test fixtures, and generated or vendored code. Remove whitespace left by the deletion.

Preserve the executable interpreter line on the [prepack script](scripts/prepack-build.mjs). The [package artifact test](test/package-artifact.test.ts) checks that the script ships in the tarball.

## Temporary checkouts and guest images

- Create each temporary checkout, guest image, or qualification tree under one task-owned root from `mktemp -d`, named `<repo>-<purpose>.XXXXXX`.
- Delete a root as soon as its result is recorded and no queued run, publisher, or resume step still names it. Record the result, not the tree.
- If you must keep a root, record its path and its consumer in the campaign state. Delete it when that consumer finishes.
- Before you create a tree or guest larger than about 5 GB, check free space on that volume. If free space would fall below 50 GB, first delete your own finished roots. If that is not enough, stop and report.
- Measure reclaimed space with `df` before and after. `du` overcounts APFS clones.
