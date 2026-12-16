import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createDocsFixture(t: TestContext): string {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "proxyline-docs-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  fs.cpSync(path.join(repoRoot, "scripts"), path.join(fixture, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixture, "docs"));
  return fixture;
}

function runDocsBuild(cwd: string): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ["scripts/build-docs-site.mjs"], {
    cwd,
    encoding: "utf8",
  });
}

test("coverage runner distinguishes a failed probe from unsupported thresholds", () => {
  const fixture = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    childProcess.spawnSync = (_file, args) => {
      if (args.includes("--help")) {
        return process.argv[1] === "failed"
          ? { status: 17, stderr: "help probe failed" }
          : { status: 0, stdout: "--experimental-test-coverage" };
      }
      console.log(JSON.stringify(args.filter(arg => arg.includes("coverage"))));
      return { status: 0 };
    };
    syncBuiltinESMExports();
    await import("./scripts/run-coverage.mjs");
  `;
  const run = (probe: string) => spawnSync(process.execPath, ["--input-type=module", "-e", fixture, probe], {
    cwd: repoRoot, encoding: "utf8",
  });

  const failed = run("failed");
  assert.equal(failed.status, 17, failed.stderr);
  assert.match(failed.stderr, /Unable to inspect Node coverage flags: help probe failed/);
  assert.equal(failed.stdout, "");

  const partial = run("partial");
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stderr, /Native coverage thresholds are unavailable/);
  assert.deepEqual(JSON.parse(partial.stdout), ["--experimental-test-coverage"]);
});

test("docs builder preserves query ampersands in markdown link hrefs", (t) => {
  const fixture = createDocsFixture(t);
  fs.writeFileSync(
    path.join(fixture, "docs", "README.md"),
    [
      "---",
      "title: Home",
      "permalink: /",
      "---",
      "",
      "# Home",
      "",
      "[`query`](https://example.test/search?a=1&b=2)",
      "[`a*b*`](https://example.test/code)",
      "[**bold**](https://example.test/bold)",
      "[a\\|b](https://example.test/pipe)",
      "[line<br>break](https://example.test/break)",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(fixture, "docs", "getting-started.md"), "# Getting Started\n");

  const result = runDocsBuild(fixture);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const html = fs.readFileSync(path.join(fixture, "dist", "docs-site", "index.html"), "utf8");
  assert.match(html, /<a href="https:\/\/example\.test\/search\?a=1&amp;b=2"><code>query<\/code><\/a>/);
  assert.match(html, /<a href="https:\/\/example\.test\/code"><code>a\*b\*<\/code><\/a>/);
  assert.match(html, /<a href="https:\/\/example\.test\/bold"><strong>bold<\/strong><\/a>/);
  assert.match(html, /<a href="https:\/\/example\.test\/pipe">a\|b<\/a>/);
  assert.match(html, /<a href="https:\/\/example\.test\/break">line<br>break<\/a>/);
  assert.doesNotMatch(html, /amp;amp/);
  assert.doesNotMatch(html, /@@CODE/);
});

test("docs builder preserves code through a closing fence or the end of the page", (t) => {
  const fixture = createDocsFixture(t);
  fs.writeFileSync(path.join(fixture, "docs", "getting-started.md"), "# Guide\n");
  fs.writeFileSync(path.join(fixture, "docs", "README.md"), [
    "# Home", "", "```text", "first", "```js", "still code", "```",
    "", "after the closed block", "", "```text", "last <line>",
  ].join("\n"));

  const result = runDocsBuild(fixture);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const html = fs.readFileSync(path.join(fixture, "dist", "docs-site", "index.html"), "utf8");
  assert.ok(html.includes('<pre><code class="language-text">first\n```js\nstill code</code></pre>'));
  assert.ok(html.includes("<p>after the closed block</p>"));
  assert.ok(html.includes('<pre><code class="language-text">last &lt;line&gt;</code></pre>'));
});

test("docs directives inside fenced examples are literal", (t) => {
  const fixture = createDocsFixture(t);
  fs.writeFileSync(path.join(fixture, "docs", "getting-started.md"), "# Guide\n");
  fs.writeFileSync(path.join(fixture, "docs", "README.md"), [
    "# Home {: .page}", "", "prose {: .outside}", "{: .standalone}", "",
    "> ```text", "> quoted {: .inside}", "> ```", "",
    "| first | second |", "| --- | --- |", "| a | b |",
    "```text", "``` {: .example}", "{: .note}", "still code",
  ].join("\n"));
  const result = runDocsBuild(fixture);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const html = fs.readFileSync(path.join(fixture, "dist", "docs-site", "index.html"), "utf8");
  assert.ok(html.includes("<p>prose</p>"));
  assert.doesNotMatch(html, /\{:\s*\.(?:page|outside|standalone)\}/);
  assert.ok(html.includes('<pre><code class="language-text">quoted {: .inside}</code></pre>'));
  assert.ok(html.includes('<pre><code class="language-text">``` {: .example}\n{: .note}\nstill code</code></pre>'));
});

test("docs builder rejects duplicate output paths", (t) => {
  const fixture = createDocsFixture(t);
  fs.writeFileSync(
    path.join(fixture, "docs", "README.md"),
    "---\ntitle: Home\npermalink: /\n---\n\n# Home\n",
  );
  fs.writeFileSync(
    path.join(fixture, "docs", "api-reference.md"),
    "---\ntitle: API\npermalink: /\n---\n\n# API\n",
  );

  const result = runDocsBuild(fixture);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Duplicate docs output path "index\.html"/);
});

test("docs builder removes generated heading markup without reviving tags", (t) => {
  const fixture = createDocsFixture(t);
  fs.writeFileSync(
    path.join(fixture, "docs", "README.md"),
    [
      "---",
      "title: Home",
      "permalink: /",
      "---",
      "",
      "# Home",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(fixture, "docs", "getting-started.md"),
    [
      "# Getting Started",
      "",
      "## **First** heading",
      "",
      "## Literal `<scr<script>ipt>` heading",
      "",
    ].join("\n"),
  );

  const result = runDocsBuild(fixture);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const html = fs.readFileSync(
    path.join(fixture, "dist", "docs-site", "getting-started.html"),
    "utf8",
  );
  assert.match(html, /class="toc-l2"[^>]*>First heading<\/a>/);
  assert.doesNotMatch(html, /class="toc-l2"[^>]*><strong>/);
  assert.doesNotMatch(html, /<script>ipt/);
});

test("docs permalinks cannot escape or alias another output", (t) => {
  const fixture = createDocsFixture(t);
  const page = path.join(fixture, "docs", "README.md");
  for (const permalink of ["/../../outside", "/..\\outside"]) {
    fs.writeFileSync(page, `---\npermalink: ${permalink}\n---\n# Home\n`);
    const result = runDocsBuild(fixture);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid docs permalink/);
    assert.equal(fs.existsSync(path.join(fixture, "outside", "index.html")), false);
  }
  fs.writeFileSync(page, "---\npermalink: /guide/./api/\n---\n# Home\n");
  fs.writeFileSync(path.join(fixture, "docs", "other.md"), "---\npermalink: /guide//api\n---\n# Other\n");
  assert.match(runDocsBuild(fixture).stderr, /Duplicate docs output path/);
  fs.writeFileSync(page, "---\npermalink: /GUIDE/api\n---\n# Home\n");
  assert.match(runDocsBuild(fixture).stderr, /Duplicate docs output path/);
});

test("docs builder validates same-page fragment links", (t) => {
  const fixture = createDocsFixture(t);
  const page = path.join(fixture, "docs", "README.md");
  fs.writeFileSync(path.join(fixture, "docs", "getting-started.md"), "# Guide\n");
  fs.writeFileSync(page, "# Home\n\n## Details\n\n[valid](#details) [encoded](#d%65tails) [top](#)\n");
  assert.equal(runDocsBuild(fixture).status, 0);
  fs.appendFileSync(page, "\n[missing](#typo)\n");
  fs.appendFileSync(page, "\n[partial](README.md#details#absent)\n");
  const failure = runDocsBuild(fixture).stderr;
  assert.match(failure, /#typo -> missing anchor/);
  assert.match(failure, /#details#absent -> missing anchor/);
});

test("CRLF frontmatter selects the same permalink as LF", (t) => {
  const fixture = createDocsFixture(t);
  fs.writeFileSync(path.join(fixture, "docs", "README.md"), "# Home\n");
  fs.writeFileSync(path.join(fixture, "docs", "getting-started.md"),
    "---\r\npermalink: /intro/\r\n---\r\n# Guide\r\n");
  const result = runDocsBuild(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(fixture, "dist", "docs-site", "intro", "index.html")));
});

test("prepack build does not install or rewrite dependencies", () => {
  const script = fs.readFileSync(path.join(repoRoot, "scripts", "prepack-build.mjs"), "utf8");

  assert.doesNotMatch(script, /pnpm"\s*,\s*\[[\s\S]*"add"/);
  assert.doesNotMatch(script, /lockfile=false/);
});
