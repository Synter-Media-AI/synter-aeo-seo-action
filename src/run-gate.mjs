#!/usr/bin/env node
/**
 * Synter AEO & SEO CI Gate (Zero-Dependency Node 22 ESM).
 *
 * Deterministically audits a checked-out site repository for:
 *  1. robots.txt AI crawler access (GPTBot, OAI-SearchBot, ChatGPT-User,
 *     ClaudeBot, PerplexityBot, Google-Extended)
 *  2. llms.txt presence, valid UTF-8 Markdown, non-empty, <= 50 KB, H1 heading,
 *     and canonical HTTPS links
 *  3. HTML / campaign landing pages for <title>, <meta name="description">,
 *     <link rel="canonical">, <h1>, valid application/ld+json JSON-LD,
 *     zero javascript: CTAs, and optional data-synter-attribution="utm-passthrough"
 *     with same-origin link hygiene
 *
 * Emits a Markdown report (appending to GITHUB_STEP_SUMMARY when set) and exits
 * 0 on pass or 1 on regression.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const AI_CRAWLERS = Object.freeze([
  "GPTBot",
  "OAI-SearchBot",
  "ChatGPT-User",
  "ClaudeBot",
  "PerplexityBot",
  "Google-Extended",
]);

export const MAX_LLMS_TXT_BYTES = 50 * 1024; // 50 KB (51,200 bytes)
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  ".turbo",
  ".svelte-kit",
  "coverage",
]);
const MAX_HTML_FILES = 200;

function parseBool(value, defaultValue) {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null) return defaultValue;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

function parseMinScore(value, defaultValue = 75) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(100, Math.round(value)));
  }
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.max(0, Math.min(100, parsed));
}

function isWithinDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

/**
 * Resolve public_dir from explicit input or auto-detect public, apps/web/public, or root_dir.
 */
export function resolvePublicDir(rootDir, configuredPublicDir = "") {
  const absRoot = path.resolve(rootDir || ".");
  const explicit = String(configuredPublicDir || "").trim();
  if (explicit) {
    const resolved = path.resolve(absRoot, explicit);
    if (!isWithinDir(absRoot, resolved)) {
      throw new Error(
        `public_dir '${explicit}' escapes root_dir '${absRoot}'.`,
      );
    }
    return resolved;
  }

  const candidates = [
    path.join(absRoot, "public"),
    path.join(absRoot, "apps", "web", "public"),
    absRoot,
  ];

  for (const candidate of candidates) {
    if (
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isDirectory() &&
      (fs.existsSync(path.join(candidate, "robots.txt")) ||
        fs.existsSync(path.join(candidate, "llms.txt")))
    ) {
      return candidate;
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }

  return absRoot;
}

function parseRobotsGroups(content) {
  const groups = [];
  let current = { agents: [], rules: [] };
  let seenRule = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, "").trim();
    if (!noComment) continue;
    const colonIdx = noComment.indexOf(":");
    if (colonIdx === -1) continue;

    const field = noComment.slice(0, colonIdx).trim().toLowerCase();
    const value = noComment.slice(colonIdx + 1).trim();

    if (field === "user-agent") {
      if (seenRule && current.agents.length > 0) {
        groups.push(current);
        current = { agents: [], rules: [] };
        seenRule = false;
      }
      if (value) {
        current.agents.push(value.toLowerCase());
      }
    } else if (field === "allow" || field === "disallow") {
      seenRule = true;
      current.rules.push({ type: field, path: value });
    }
  }

  if (current.agents.length > 0 || current.rules.length > 0) {
    groups.push(current);
  }

  return groups;
}

function ruleMatchesRoot(rulePath) {
  if (!rulePath) return false;
  return (
    rulePath === "/" || rulePath === "/$" || /^\/\*+$/.test(rulePath)
  );
}

function isRootBlockedByRules(rules) {
  let bestLen = -1;
  let bestType = null;

  for (const rule of rules) {
    if (!ruleMatchesRoot(rule.path)) continue;
    const matchLen = rule.path.length;
    if (
      matchLen > bestLen ||
      (matchLen === bestLen && rule.type === "allow" && bestType === "disallow")
    ) {
      bestLen = matchLen;
      bestType = rule.type;
    }
  }

  return bestType === "disallow";
}

/**
 * Audit robots.txt for accidental Disallow: / blocks on AI crawlers.
 */
export function auditRobotsTxt(
  robotsPath,
  { requireAiCrawlersAllowed = true } = {},
) {
  if (!robotsPath || !fs.existsSync(robotsPath)) {
    return {
      found: false,
      path: robotsPath || null,
      passed: true,
      blockedCrawlers: [],
      allowedCrawlers: [...AI_CRAWLERS],
      issues: [],
      note: "robots.txt not found; default crawl access assumed.",
    };
  }

  const content = fs.readFileSync(robotsPath, "utf-8");
  const groups = parseRobotsGroups(content);

  const blockedCrawlers = [];
  const allowedCrawlers = [];

  for (const bot of AI_CRAWLERS) {
    const botLower = bot.toLowerCase();
    const specificRules = groups
      .filter((g) => g.agents.includes(botLower))
      .flatMap((g) => g.rules);
    const effectiveRules =
      specificRules.length > 0
        ? specificRules
        : groups
            .filter((g) => g.agents.includes("*"))
            .flatMap((g) => g.rules);

    if (isRootBlockedByRules(effectiveRules)) {
      blockedCrawlers.push(bot);
    } else {
      allowedCrawlers.push(bot);
    }
  }

  const issues = [];
  if (requireAiCrawlersAllowed && blockedCrawlers.length > 0) {
    issues.push({
      code: "AI_CRAWLERS_BLOCKED",
      severity: "blocking",
      file: robotsPath,
      message: `robots.txt blocks AI crawlers with Disallow: /: ${blockedCrawlers.join(", ")}.`,
    });
  }

  return {
    found: true,
    path: robotsPath,
    passed: issues.length === 0,
    blockedCrawlers,
    allowedCrawlers,
    issues,
    note:
      blockedCrawlers.length === 0
        ? "All tracked AI crawlers are allowed."
        : `Blocked: ${blockedCrawlers.join(", ")}`,
  };
}

/**
 * Audit llms.txt presence, valid UTF-8 Markdown, size <= 50 KB, H1 heading, and canonical links.
 */
export function auditLlmsTxt(llmsPath, { requireLlmsTxt = true } = {}) {
  const issues = [];
  if (!llmsPath || !fs.existsSync(llmsPath)) {
    if (requireLlmsTxt) {
      issues.push({
        code: "MISSING_LLMS_TXT",
        severity: "blocking",
        file: llmsPath || "llms.txt",
        message: "Required llms.txt file was not found.",
      });
    }
    return {
      found: false,
      path: llmsPath || null,
      bytes: 0,
      passed: issues.length === 0,
      hasHeading: false,
      canonicalLinkCount: 0,
      issues,
    };
  }

  const buf = fs.readFileSync(llmsPath);
  const bytes = buf.byteLength;

  if (bytes === 0) {
    issues.push({
      code: "EMPTY_LLMS_TXT",
      severity: "blocking",
      file: llmsPath,
      message: "llms.txt is empty.",
    });
    return {
      found: true,
      path: llmsPath,
      bytes,
      passed: false,
      hasHeading: false,
      canonicalLinkCount: 0,
      issues,
    };
  }

  if (bytes > MAX_LLMS_TXT_BYTES) {
    issues.push({
      code: "LLMS_TXT_TOO_LARGE",
      severity: "blocking",
      file: llmsPath,
      message: `llms.txt is ${bytes} bytes (exceeds ${MAX_LLMS_TXT_BYTES} byte / 50 KB limit).`,
    });
  }

  let text = "";
  let validUtf8 = true;
  if (buf.includes(0)) {
    validUtf8 = false;
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
      validUtf8 = false;
    }
  }

  if (!validUtf8) {
    issues.push({
      code: "LLMS_TXT_INVALID_UTF8",
      severity: "blocking",
      file: llmsPath,
      message: "llms.txt is not valid UTF-8 Markdown.",
    });
    return {
      found: true,
      path: llmsPath,
      bytes,
      passed: false,
      hasHeading: false,
      canonicalLinkCount: 0,
      issues,
    };
  }

  if (!text.trim()) {
    issues.push({
      code: "EMPTY_LLMS_TXT",
      severity: "blocking",
      file: llmsPath,
      message: "llms.txt contains only whitespace.",
    });
  }

  const hasHeading = /^\s*#\s+\S/m.test(text);
  if (!hasHeading) {
    issues.push({
      code: "LLMS_TXT_MISSING_HEADING",
      severity: "blocking",
      file: llmsPath,
      message: "llms.txt must contain a Markdown '# ' top-level heading.",
    });
  }

  const canonicalLinks = text.match(/\[[^\]]+\]\(https:\/\/[^)\s]+\)/g) ?? [];
  if (canonicalLinks.length === 0) {
    issues.push({
      code: "LLMS_TXT_MISSING_CANONICAL_LINKS",
      severity: "blocking",
      file: llmsPath,
      message:
        "llms.txt must contain at least one canonical Markdown link ([Label](https://...)).",
    });
  }

  const enforcedIssues = requireLlmsTxt
    ? issues
    : issues.map((issue) => ({ ...issue, severity: "warning" }));

  return {
    found: true,
    path: llmsPath,
    bytes,
    passed: enforcedIssues.every((i) => i.severity !== "blocking"),
    hasHeading,
    canonicalLinkCount: canonicalLinks.length,
    issues: enforcedIssues,
  };
}

/**
 * Match a POSIX relative path against a simple glob pattern supporting *, **, and ?.
 */
export function matchSimpleGlob(relativePosixPath, pattern) {
  const cleanPattern = String(pattern || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!cleanPattern) return false;
  if (cleanPattern === relativePosixPath) return true;

  let regexStr = "^";
  for (let i = 0; i < cleanPattern.length; i += 1) {
    const ch = cleanPattern[i];
    if (ch === "*") {
      if (cleanPattern[i + 1] === "*") {
        if (cleanPattern[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(relativePosixPath);
}

function walkFiles(baseDir, currentDir, out) {
  if (!fs.existsSync(currentDir)) return;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (out.length >= MAX_HTML_FILES) return;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkFiles(baseDir, path.join(currentDir, entry.name), out);
    } else if (entry.isFile()) {
      const fullPath = path.join(currentDir, entry.name);
      if (/\.(?:html|htm)$/i.test(entry.name)) {
        out.push(fullPath);
      }
    }
  }
}

function discoverHtmlPages(rootDir, publicDir, campaignPagesGlob) {
  const rawGlob = Array.isArray(campaignPagesGlob)
    ? campaignPagesGlob.join(",")
    : String(campaignPagesGlob || "");
  const patterns = rawGlob
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (patterns.length > 0) {
    for (const pat of patterns) {
      if (pat.includes("..") || path.isAbsolute(pat)) {
        throw new Error(
          `campaign_pages_glob pattern '${pat}' must be relative to root_dir without '..'.`,
        );
      }
    }

    const allHtmlFiles = [];
    walkFiles(rootDir, rootDir, allHtmlFiles);
    const matched = [];
    const seen = new Set();

    for (const absFile of allHtmlFiles) {
      const relPosix = toPosix(path.relative(rootDir, absFile));
      if (patterns.some((pat) => matchSimpleGlob(relPosix, pat))) {
        if (!seen.has(absFile)) {
          seen.add(absFile);
          matched.push(absFile);
        }
      }
    }

    // Also allow explicit direct file paths in case a repo has > MAX_HTML_FILES total.
    for (const pat of patterns) {
      if (!/[*?]/.test(pat)) {
        const direct = path.resolve(rootDir, pat);
        if (
          isWithinDir(rootDir, direct) &&
          fs.existsSync(direct) &&
          fs.statSync(direct).isFile() &&
          !seen.has(direct)
        ) {
          seen.add(direct);
          matched.push(direct);
        }
      }
    }

    matched.sort();
    return { files: matched, explicitGlobUsed: true };
  }

  const discovered = [];
  walkFiles(publicDir, publicDir, discovered);
  return { files: discovered, explicitGlobUsed: false };
}

function stripTags(html) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMetaContent(html, attrName, attrValue) {
  const r1 = new RegExp(
    `<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${attrValue}["'][^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*>`,
    "i",
  );
  const m1 = html.match(r1);
  if (m1?.[1] !== undefined) return m1[1].trim();

  const r2 = new RegExp(
    `<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']*)["'][^>]*\\b${attrName}\\s*=\\s*["']${attrValue}["'][^>]*>`,
    "i",
  );
  const m2 = html.match(r2);
  return m2?.[1] !== undefined ? m2[1].trim() : "";
}

/**
 * Audit a single HTML document deterministically for SEO, AEO, CTA safety, and optional UTM passthrough.
 */
export function auditHtmlPage(
  html,
  {
    relativePath = "page.html",
    minSeoScore = 75,
    requireUtmPassthrough = false,
  } = {},
) {
  const source = String(html || "");
  const issues = [];
  const findings = [];
  let score = 0;

  // 1. <title> (15 pts)
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : "";
  if (title) {
    score += 10;
    if (title.length >= 20 && title.length <= 70) {
      score += 5;
    } else {
      findings.push(`Title length is ${title.length} chars (recommended 20-70).`);
    }
  } else {
    findings.push("Missing <title> element.");
  }

  // 2. <meta name="description"> (15 pts)
  const description = extractMetaContent(source, "name", "description");
  if (description) {
    score += 10;
    if (description.length >= 50 && description.length <= 170) {
      score += 5;
    } else {
      findings.push(
        `Meta description length is ${description.length} chars (recommended 50-170).`,
      );
    }
  } else {
    findings.push('Missing <meta name="description">.');
  }

  // 3. <link rel="canonical"> (15 pts)
  const canonMatch =
    source.match(
      /<link\b[^>]*\brel\s*=\s*["'][^"']*\bcanonical\b[^"']*["'][^>]*\bhref\s*=\s*["']([^"']+)["']/i,
    ) ||
    source.match(
      /<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["'][^"']*\bcanonical\b[^"']*["']/i,
    );
  const canonical = canonMatch?.[1]?.trim() || "";
  if (canonical && canonical.startsWith("https://")) {
    score += 15;
  } else if (canonical) {
    score += 8;
    findings.push(`Canonical URL '${canonical}' should be absolute https://.`);
  } else {
    findings.push('Missing <link rel="canonical"> tag.');
  }

  // 4. <h1> (15 pts)
  const h1Matches = [...source.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
    .map((m) => stripTags(m[1]))
    .filter(Boolean);
  if (h1Matches.length === 1) {
    score += 15;
  } else if (h1Matches.length > 1) {
    score += 8;
    findings.push(`Found ${h1Matches.length} <h1> headings (expected 1).`);
  } else {
    findings.push("Missing <h1> heading.");
  }

  // 5. Valid application/ld+json JSON-LD (20 pts)
  const ldRegex =
    /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let validJsonLdCount = 0;
  let invalidJsonLdCount = 0;
  let ldMatch;
  while ((ldMatch = ldRegex.exec(source)) !== null) {
    const rawJson = (ldMatch[1] || "").trim();
    if (!rawJson) {
      invalidJsonLdCount += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === "object") {
        validJsonLdCount += 1;
      } else {
        invalidJsonLdCount += 1;
      }
    } catch {
      invalidJsonLdCount += 1;
    }
  }
  if (invalidJsonLdCount > 0) {
    issues.push({
      code: "INVALID_JSONLD",
      severity: "blocking",
      file: relativePath,
      message: `${relativePath} contains ${invalidJsonLdCount} malformed application/ld+json block(s).`,
    });
  } else if (validJsonLdCount > 0) {
    score += 20;
  } else {
    findings.push("Missing valid application/ld+json structured data.");
  }

  // 6. Safe CTAs / zero javascript: links (10 pts + hard blocker)
  const jsLinks =
    source.match(/<a\b[^>]*\bhref\s*=\s*["']\s*javascript:/gi) ?? [];
  if (jsLinks.length > 0) {
    issues.push({
      code: "JAVASCRIPT_CTA_FORBIDDEN",
      severity: "blocking",
      file: relativePath,
      message: `${relativePath} contains ${jsLinks.length} forbidden javascript: CTA link(s).`,
    });
  } else {
    score += 10;
  }

  // 7. Semantic & indexability hygiene (10 pts)
  const metaRobots = extractMetaContent(source, "name", "robots").toLowerCase();
  if (!metaRobots.includes("noindex")) {
    score += 4;
  } else {
    findings.push("Page contains meta robots noindex.");
  }
  if (/<html\b[^>]*\blang\s*=\s*["'][^"']+["']/i.test(source)) {
    score += 3;
  } else {
    findings.push("Missing lang attribute on <html>.");
  }
  if (extractMetaContent(source, "name", "viewport")) {
    score += 3;
  } else {
    findings.push('Missing <meta name="viewport">.');
  }

  // Optional UTM passthrough & same-origin check
  let hasUtmPassthrough = false;
  const utmScriptMatch = source.match(
    /<script\b([^>]*\bdata-synter-attribution\s*=\s*["']utm-passthrough["'][^>]*)>([\s\S]*?)<\/script>/i,
  );
  const hasSynterUtmId =
    /\bid\s*=\s*["']synter-utm-passthrough["']/i.test(source);
  const hasInlineSameOriginUtm =
    /utm_source/i.test(source) &&
    /URLSearchParams/.test(source) &&
    /(?:window\.)?location\.origin/.test(source);

  if (utmScriptMatch || hasSynterUtmId || hasInlineSameOriginUtm) {
    hasUtmPassthrough = true;
    if (utmScriptMatch) {
      const attrs = utmScriptMatch[1] || "";
      const inlineBody = (utmScriptMatch[2] || "").trim();
      const hasExternalSrc = /\bsrc\s*=\s*["'][^"']+["']/i.test(attrs);
      if (
        !hasExternalSrc &&
        inlineBody.length > 0 &&
        /href/i.test(inlineBody) &&
        !/origin/i.test(inlineBody)
      ) {
        issues.push({
          code: "UNSAFE_CROSS_ORIGIN_UTM_PASSTHROUGH",
          severity: "blocking",
          file: relativePath,
          message: `${relativePath} inline utm-passthrough script mutates links without a same-origin check.`,
        });
      }
    }
  }

  if (requireUtmPassthrough && !hasUtmPassthrough) {
    issues.push({
      code: "MISSING_UTM_PASSTHROUGH",
      severity: "blocking",
      file: relativePath,
      message: `${relativePath} is missing data-synter-attribution="utm-passthrough" (or same-origin UTM passthrough script).`,
    });
  }

  if (score < minSeoScore) {
    issues.push({
      code: "BELOW_MIN_SEO_SCORE",
      severity: "blocking",
      file: relativePath,
      message: `${relativePath} scored ${score}/100 (minimum required: ${minSeoScore}). ${findings.join(" ")}`.trim(),
    });
  }

  return {
    file: relativePath,
    score,
    passed: issues.length === 0,
    hasTitle: Boolean(title),
    hasDescription: Boolean(description),
    hasCanonical: Boolean(canonical),
    h1Count: h1Matches.length,
    validJsonLdCount,
    javascriptCtaCount: jsLinks.length,
    hasUtmPassthrough,
    findings,
    issues,
  };
}

/**
 * Run the full deterministic Synter AEO & SEO repository gate.
 */
export function runGate(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? ".");
  const requireLlmsTxt = parseBool(options.requireLlmsTxt, true);
  const requireAiCrawlersAllowed = parseBool(
    options.requireAiCrawlersAllowed,
    true,
  );
  const minSeoScore = parseMinScore(options.minSeoScore, 75);
  const requireUtmPassthrough = parseBool(options.requireUtmPassthrough, false);
  const campaignPagesGlob = options.campaignPagesGlob ?? "";

  const publicDir = resolvePublicDir(rootDir, options.publicDir ?? "");

  const robotsPathCandidate = fs.existsSync(path.join(publicDir, "robots.txt"))
    ? path.join(publicDir, "robots.txt")
    : fs.existsSync(path.join(rootDir, "robots.txt"))
      ? path.join(rootDir, "robots.txt")
      : path.join(publicDir, "robots.txt");

  const llmsPathCandidate = fs.existsSync(path.join(publicDir, "llms.txt"))
    ? path.join(publicDir, "llms.txt")
    : fs.existsSync(path.join(rootDir, "llms.txt"))
      ? path.join(rootDir, "llms.txt")
      : path.join(publicDir, "llms.txt");

  const robots = auditRobotsTxt(robotsPathCandidate, {
    requireAiCrawlersAllowed,
  });
  const llms = auditLlmsTxt(llmsPathCandidate, { requireLlmsTxt });

  const { files: htmlFiles, explicitGlobUsed } = discoverHtmlPages(
    rootDir,
    publicDir,
    campaignPagesGlob,
  );

  const pages = [];
  const discoveryIssues = [];

  if (explicitGlobUsed && htmlFiles.length === 0) {
    discoveryIssues.push({
      code: "NO_MATCHING_CAMPAIGN_PAGES",
      severity: "blocking",
      file: String(campaignPagesGlob),
      message: `campaign_pages_glob '${campaignPagesGlob}' matched 0 HTML files.`,
    });
  }

  for (const absFile of htmlFiles) {
    const relPath = toPosix(path.relative(rootDir, absFile));
    const html = fs.readFileSync(absFile, "utf-8");
    pages.push(
      auditHtmlPage(html, {
        relativePath: relPath,
        minSeoScore,
        requireUtmPassthrough,
      }),
    );
  }

  const allIssues = [
    ...robots.issues,
    ...llms.issues,
    ...discoveryIssues,
    ...pages.flatMap((p) => p.issues),
  ];
  const blockingIssues = allIssues.filter((i) => i.severity === "blocking");
  const minPageScore =
    pages.length > 0 ? Math.min(...pages.map((p) => p.score)) : 100;

  return {
    passed: blockingIssues.length === 0,
    config: {
      rootDir,
      publicDir,
      requireLlmsTxt,
      requireAiCrawlersAllowed,
      minSeoScore,
      campaignPagesGlob: String(campaignPagesGlob || ""),
      requireUtmPassthrough,
    },
    robots,
    llms,
    pages,
    minPageScore,
    blockingIssues,
    allIssues,
  };
}

/**
 * Format a crisp GitHub Step Summary Markdown report (no em/en dashes).
 */
export function formatMarkdownSummary(report) {
  const statusBadge = report.passed ? "PASS" : "FAIL";
  const lines = [
    `## Synter AEO & SEO Gate: ${statusBadge}`,
    "",
    "| Check | Status | Details |",
    "| --- | --- | --- |",
    `| AI Crawlers (robots.txt) | ${report.robots.passed ? "PASS" : "FAIL"} | ${report.robots.note} |`,
    `| llms.txt | ${report.llms.passed ? "PASS" : "FAIL"} | ${report.llms.found ? `${report.llms.bytes} bytes, ${report.llms.canonicalLinkCount} canonical link(s)` : "Not found"} |`,
    `| HTML Landing Pages | ${report.pages.every((p) => p.passed) && !report.blockingIssues.some((i) => i.code === "NO_MATCHING_CAMPAIGN_PAGES") ? "PASS" : "FAIL"} | ${report.pages.length} audited (min score: ${report.minPageScore}/100, required: ${report.config.minSeoScore}) |`,
  ];

  if (report.pages.length > 0) {
    lines.push(
      "",
      "### Audited HTML Pages",
      "",
      "| File | Score | JSON-LD | UTM Passthrough | Status |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const page of report.pages) {
      lines.push(
        `| \`${page.file}\` | ${page.score}/100 | ${page.validJsonLdCount} | ${page.hasUtmPassthrough ? "Yes" : "No"} | ${page.passed ? "PASS" : "FAIL"} |`,
      );
    }
  }

  if (report.blockingIssues.length > 0) {
    lines.push("", "### Blocking Regressions", "");
    for (const issue of report.blockingIssues) {
      lines.push(`- **${issue.code}**: ${issue.message}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function appendGithubFile(envVar, content) {
  const target = process.env[envVar];
  if (target) {
    fs.appendFileSync(target, content, "utf-8");
  }
}

function main() {
  const report = runGate({
    rootDir: process.env.INPUT_ROOT_DIR || ".",
    publicDir: process.env.INPUT_PUBLIC_DIR || "",
    requireLlmsTxt: process.env.INPUT_REQUIRE_LLMS_TXT ?? "true",
    requireAiCrawlersAllowed:
      process.env.INPUT_REQUIRE_AI_CRAWLERS_ALLOWED ?? "true",
    minSeoScore: process.env.INPUT_MIN_SEO_SCORE ?? "75",
    campaignPagesGlob: process.env.INPUT_CAMPAIGN_PAGES_GLOB || "",
    requireUtmPassthrough: process.env.INPUT_REQUIRE_UTM_PASSTHROUGH ?? "false",
  });

  const markdown = formatMarkdownSummary(report);
  process.stdout.write(markdown);
  appendGithubFile("GITHUB_STEP_SUMMARY", markdown);

  const outputs = [
    `passed=${report.passed ? "true" : "false"}`,
    `min_page_score=${report.minPageScore}`,
    `pages_audited=${report.pages.length}`,
    `blocking_issues=${report.blockingIssues.length}`,
    "",
  ].join("\n");
  appendGithubFile("GITHUB_OUTPUT", outputs);

  process.exitCode = report.passed ? 0 : 1;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
