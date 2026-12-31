# Synter AEO & SEO GitHub Action

Zero-dependency composite GitHub Action that blocks AEO and SEO regressions on pull requests before they reach production.

## What It Checks

1. **AI Crawler Access (`robots.txt`)**: Verifies `GPTBot`, `OAI-SearchBot`, `ChatGPT-User`, `ClaudeBot`, `PerplexityBot`, and `Google-Extended` are not accidentally blocked with `Disallow: /`.
2. **Valid `llms.txt`**: Verifies `llms.txt` exists, is valid UTF-8 Markdown, non-empty, `<= 50 KB`, has a `# ` heading, and includes canonical HTTPS Markdown links.
3. **HTML & Campaign Landing Pages**: Scores audited `.html` / `.htm` files deterministically on `<title>`, `<meta name="description">`, `<link rel="canonical">`, `<h1>`, valid `application/ld+json` structured data, clean CTAs (zero `javascript:` links), and optional `data-synter-attribution="utm-passthrough"` same-origin UTM forwarding.
4. **GitHub Step Summary**: Writes a structured Markdown report directly to `GITHUB_STEP_SUMMARY` and exits `1` on any blocking regression.

## Quickstart Workflow

Install this workflow automatically in any repo with one command:

```bash
npx -y @synterai/mcp-server@latest init --yes --ci
```

Or copy this workflow into `.github/workflows/synter-aeo-gate.yml`:

```yaml
name: Synter AEO & SEO Gate

on:
  pull_request:
    branches: [main]

permissions:
  contents: read

jobs:
  aeo-seo-gate:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node 22
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      - name: Run Synter AEO & SEO Gate
        uses: Synter-Media-AI/synter-aeo-seo-action@v1
        with:
          root_dir: "."
          public_dir: ""
          require_llms_txt: "true"
          require_ai_crawlers_allowed: "true"
          min_seo_score: "75"
          campaign_pages_glob: "public/lp/**/*.html"
          require_utm_passthrough: "false"
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `root_dir` | `.` | Repository root directory to audit. |
| `public_dir` | `""` | Public static directory. Auto-detects `public`, `apps/web/public`, or `root_dir` when blank. |
| `require_llms_txt` | `true` | Require a valid `llms.txt` (`<= 50 KB`, UTF-8, `#` heading, canonical HTTPS links). |
| `require_ai_crawlers_allowed` | `true` | Fail if `robots.txt` blocks tracked AI crawlers with `Disallow: /`. |
| `min_seo_score` | `75` | Minimum 0-100 SEO/AEO score for every audited HTML file. |
| `campaign_pages_glob` | `""` | Optional comma-separated relative paths or globs (for example `public/lp/**/*.html`). |
| `require_utm_passthrough` | `false` | Require `data-synter-attribution="utm-passthrough"` or same-origin UTM passthrough script on audited HTML pages. |

## Outputs

| Output | Description |
| --- | --- |
| `passed` | `true` or `false` |
| `min_page_score` | Lowest score across audited HTML pages (0-100) |
| `pages_audited` | Number of audited HTML pages |
| `blocking_issues` | Count of blocking regressions |

## Local Verification

```bash
node --test tests/run-gate.test.mjs
```
