# Repository Instructions

## Shared Maintainer Skills

Before Crabbox work, read [shared skill installation](.agents/skills/AGENTS.md).

## Source comments

Omit explanatory comments in hand-written source. Express intent through names and types. Use a regression test for behavior that callers depend on.

When removing comments, preserve legal and third-party notices, machine directives, required documentation tags, and text that an external tool reads. Preserve runtime strings, docstrings, test fixtures, and generated or vendored code. Remove whitespace left by the deletion.

Preserve the executable interpreter line on the [prepack script](scripts/prepack-build.mjs). The [package artifact test](test/package-artifact.test.ts) checks that the script ships in the tarball.
