import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_LLMS_TXT_BYTES,
  formatMarkdownSummary,
  runGate,
} from "../src/run-gate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUN_GATE_CLI = path.resolve(__dirname, "../src/run-gate.mjs");

const tempDirs = [];

function createFixtureRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synter-aeo-gate-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(abs, content);
    } else {
      fs.writeFileSync(abs, content, "utf-8");
    }
  }
  return dir;
}

const VALID_ROBOTS = `User-agent: *
Allow: /

User-agent: GPTBot
Allow: /

User-agent: ClaudeBot
Allow: /

Sitemap: https://synterai.com/sitemap.xml
`;

const VALID_LLMS = `# Synter

> Unified media platform for autonomous paid media execution and AEO visibility.

## Core Pages
- [Homepage](https://synterai.com): Overview of Synter Campaign IDE and 30+ connected ad platforms.
- [Documentation](https://docs.synterai.com): API, MCP tools, and OAuth setup guides.
`;

const STRONG_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Unified Media Platform for Paid Ads | Synter</title>
  <meta name="description" content="Launch and optimize campaigns across 30+ ad platforms from one workspace with spend limits, live readbacks, and AEO readiness.">
  <link rel="canonical" href="https://synterai.com/lp/unified-media">
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "WebPage",
      "name": "Unified Media Platform for Paid Ads",
      "url": "https://synterai.com/lp/unified-media"
    }
  </script>
</head>
<body>
  <main>
    <h1>Unified Media Platform for Autonomous Ad Execution</h1>
    <p>Connect Google Ads, Meta, LinkedIn, and Reddit in minutes.</p>
    <a href="https://synterai.com/signup">Start with Synter</a>
  </main>
  <script data-synter-attribution="utm-passthrough">
    (function () {
      var params = new URLSearchParams(window.location.search);
      document.querySelectorAll("a[href]").forEach(function (a) {
        var u = new URL(a.getAttribute("href"), window.location.origin);
        if (u.origin !== window.location.origin) return;
        if (params.get("utm_source")) u.searchParams.set("utm_source", params.get("utm_source"));
        a.setAttribute("href", u.toString());
      });
    })();
  </script>
</body>
</html>
`;

const STRONG_HTML_NO_UTM = STRONG_HTML.replace(
  /<script data-synter-attribution="utm-passthrough">[\s\S]*?<\/script>/,
  "",
);

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("synter-aeo-seo-action run-gate", () => {
  it("passes on a compliant repository with robots.txt, llms.txt, strong HTML, and UTM passthrough", () => {
    const repoDir = createFixtureRepo({
      "public/robots.txt": VALID_ROBOTS,
      "public/llms.txt": VALID_LLMS,
      "public/lp/unified-media.html": STRONG_HTML,
    });

    const report = runGate({
      rootDir: repoDir,
      requireLlmsTxt: true,
      requireAiCrawlersAllowed: true,
      minSeoScore: 75,
      requireUtmPassthrough: true,
    });

    assert.equal(report.passed, true);
    assert.equal(report.blockingIssues.length, 0);
    assert.equal(report.pages.length, 1);
    assert.equal(report.minPageScore, 100);
    assert.equal(report.pages[0].hasUtmPassthrough, true);

    const summary = formatMarkdownSummary(report);
    assert.match(summary, /Synter AEO & SEO Gate: PASS/);
    assert.doesNotMatch(summary, /[\u2013\u2014]/);
  });

  it("fails when robots.txt blocks GPTBot with Disallow: /", () => {
    const repoDir = createFixtureRepo({
      "public/robots.txt": `User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n`,
      "public/llms.txt": VALID_LLMS,
      "public/index.html": STRONG_HTML,
    });

    const report = runGate({
      rootDir: repoDir,
      requireLlmsTxt: true,
      requireAiCrawlersAllowed: true,
    });

    assert.equal(report.passed, false);
    assert.equal(report.robots.passed, false);
    assert.deepEqual(report.robots.blockedCrawlers, ["GPTBot"]);
    assert.ok(
      report.blockingIssues.some((i) => i.code === "AI_CRAWLERS_BLOCKED"),
    );
  });

  it("fails when wildcard Disallow: / blocks AI crawlers without explicit Allow overrides", () => {
    const repoDir = createFixtureRepo({
      "public/robots.txt": `User-agent: *\nDisallow: /\n\nUser-agent: GPTBot\nAllow: /\n`,
      "public/llms.txt": VALID_LLMS,
    });

    const report = runGate({
      rootDir: repoDir,
      requireAiCrawlersAllowed: true,
    });

    assert.equal(report.passed, false);
    assert.ok(!report.robots.blockedCrawlers.includes("GPTBot"));
    assert.ok(report.robots.blockedCrawlers.includes("ClaudeBot"));
    assert.ok(report.robots.blockedCrawlers.includes("PerplexityBot"));
  });

  it("fails when required llms.txt is missing or exceeds 50 KB", () => {
    const missingRepo = createFixtureRepo({
      "public/robots.txt": VALID_ROBOTS,
      "public/index.html": STRONG_HTML,
    });

    const missingReport = runGate({
      rootDir: missingRepo,
      requireLlmsTxt: true,
    });
    assert.equal(missingReport.passed, false);
    assert.ok(
      missingReport.blockingIssues.some((i) => i.code === "MISSING_LLMS_TXT"),
    );

    const oversizedContent = `${VALID_LLMS}\n${"a".repeat(MAX_LLMS_TXT_BYTES + 100)}`;
    const oversizedRepo = createFixtureRepo({
      "public/robots.txt": VALID_ROBOTS,
      "public/llms.txt": oversizedContent,
    });
    const oversizedReport = runGate({
      rootDir: oversizedRepo,
      requireLlmsTxt: true,
    });
    assert.equal(oversizedReport.passed, false);
    assert.ok(
      oversizedReport.blockingIssues.some(
        (i) => i.code === "LLMS_TXT_TOO_LARGE",
      ),
    );
  });

  it("fails when HTML landing page scores below min_seo_score or has javascript: CTA", () => {
    const weakHtml = `<html><body><p>Thin page with no title, canonical, h1, or JSON-LD.</p></body></html>`;
    const weakRepo = createFixtureRepo({
      "public/robots.txt": VALID_ROBOTS,
      "public/llms.txt": VALID_LLMS,
      "public/lp/weak.html": weakHtml,
    });

    const weakReport = runGate({
      rootDir: weakRepo,
      minSeoScore: 75,
    });
    assert.equal(weakReport.passed, false);
    assert.ok(weakReport.minPageScore < 75);
    assert.ok(
      weakReport.blockingIssues.some((i) => i.code === "BELOW_MIN_SEO_SCORE"),
    );

    const jsCtaHtml = STRONG_HTML.replace(
      'href="https://synterai.com/signup"',
      'href="javascript:void(0)"',
    );
    const jsRepo = createFixtureRepo({
      "public/robots.txt": VALID_ROBOTS,
      "public/llms.txt": VALID_LLMS,
      "public/lp/cta.html": jsCtaHtml,
    });

    const jsReport = runGate({
      rootDir: jsRepo,
      minSeoScore: 50,
    });
    assert.equal(jsReport.passed, false);
    assert.ok(
      jsReport.blockingIssues.some(
        (i) => i.code === "JAVASCRIPT_CTA_FORBIDDEN",
      ),
    );
  });

  it("fails when require_utm_passthrough is true and page lacks UTM passthrough", () => {
    const repoDir = createFixtureRepo({
      "public/robots.txt": VALID_ROBOTS,
      "public/llms.txt": VALID_LLMS,
      "public/lp/offer.html": STRONG_HTML_NO_UTM,
    });

    const report = runGate({
      rootDir: repoDir,
      campaignPagesGlob: "public/lp/**/*.html",
      requireUtmPassthrough: true,
    });

    assert.equal(report.passed, false);
    assert.ok(
      report.blockingIssues.some(
        (i) => i.code === "MISSING_UTM_PASSTHROUGH",
      ),
    );
  });

  it("exits 0 on pass, exits 1 on failure, and writes GITHUB_STEP_SUMMARY and GITHUB_OUTPUT via CLI", () => {
    const passRepo = createFixtureRepo({
      "apps/web/public/robots.txt": VALID_ROBOTS,
      "apps/web/public/llms.txt": VALID_LLMS,
      "apps/web/public/lp/demo.html": STRONG_HTML,
    });
    const summaryFile = path.join(passRepo, "step-summary.md");
    const outputFile = path.join(passRepo, "github-output.txt");

    const stdout = execFileSync(process.execPath, [RUN_GATE_CLI], {
      encoding: "utf-8",
      env: {
        ...process.env,
        INPUT_ROOT_DIR: passRepo,
        INPUT_PUBLIC_DIR: "",
        INPUT_REQUIRE_LLMS_TXT: "true",
        INPUT_REQUIRE_AI_CRAWLERS_ALLOWED: "true",
        INPUT_MIN_SEO_SCORE: "75",
        INPUT_REQUIRE_UTM_PASSTHROUGH: "true",
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_OUTPUT: outputFile,
      },
    });

    assert.match(stdout, /Synter AEO & SEO Gate: PASS/);
    assert.match(
      fs.readFileSync(summaryFile, "utf-8"),
      /Synter AEO & SEO Gate: PASS/,
    );
    assert.match(fs.readFileSync(outputFile, "utf-8"), /passed=true/);

    const failRepo = createFixtureRepo({
      "public/robots.txt": "User-agent: GPTBot\nDisallow: /\n",
    });

    let exitCode = 0;
    try {
      execFileSync(process.execPath, [RUN_GATE_CLI], {
        encoding: "utf-8",
        env: {
          ...process.env,
          INPUT_ROOT_DIR: failRepo,
          INPUT_REQUIRE_LLMS_TXT: "true",
          INPUT_REQUIRE_AI_CRAWLERS_ALLOWED: "true",
        },
      });
    } catch (err) {
      exitCode = err.status;
    }
    assert.equal(exitCode, 1);
  });
});
