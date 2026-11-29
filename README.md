# Gemini PR & Commit Assistant

A lightweight TypeScript GitHub Action powered by the Google Gemini API (`@google/genai`) that automatically reviews pull request diffs, flags leftover debug code or hardcoded secrets, estimates regression risk, and suggests a clean Conventional Commit title.

## Features

- **Configurable Review Modes (`pragmatic` vs. `mentor`):** Choose terse, signal-only feedback for experienced devs (`pragmatic`, default) or educational **Mentor Mode** (`mentor`), which explains *why* each bug, anti-pattern, or security issue matters in 2–3 sentences along with a collapsible corrected code snippet—ideal for university capstones, bootcamps, and junior devs.
- **Structured PR Summaries:** Generates a high-level summary and bulleted breakdown of key code changes using strict JSON schema enforcement (with PR description context).
- **Local Secret Pre-Scan & Redaction:** Deterministically detects common API keys/tokens on added lines and redacts values before sending diffs to Gemini, elevating risk to `HIGH` even when diffs are truncated.
- **Automated Safety Checks:** Flags hardcoded secrets/tokens, leftover `console.log`/debug statements, and obvious logic bugs, with prompt-injection fencing for untrusted diff content.
- **Conventional Commit Suggestions:** Recommends a clean squash-merge commit title based on the actual diff.
- **Zero Thread Spam:** Updates a single pinned bot comment (verified by bot author) on subsequent pushes, cleans up stale comments if changes become empty, and writes a GitHub Actions Job Summary.
- **Resilient API Handling:** Includes retry with exponential backoff + jitter and automatic fallback model switching for transient `429`/`503`/malformed-response spikes.
- **Smart Filtering & Opt-Outs:** Ignores lockfiles, build outputs (`dist/`, `build/`, `.next/`, `coverage/`), minified/map/snapshot files, custom glob `ignore-patterns`, draft PRs (`skip-drafts`), `[skip ai]` / `[skip gemini]` PR titles, and fork PRs without secret access.

## Example Output

### Pragmatic Mode (Default)

> ## Gemini PR Review (Risk: `HIGH`)
>
> This pull request adds a temporary login helper function containing a hardcoded secret and a debug statement.
>
> ### Key Changes
> - Added a hardcoded API secret inside the login function
> - Added a `console.log` debug statement for tracking user logins
>
> ### Flags & Checks
> - **[SECRET]** `src/auth.ts`: Potential Secret API key (sk-*) detected in added lines (value redacted before AI analysis).
> - **[DEBUG]** `src/auth.ts`: Leftover `console.log` statement found.
>
> **Suggested Squash Commit Title:** `feat(auth): add temporary login helper`

### Mentor Mode (`review-mode: mentor`)

> ## Gemini PR Review — Mentor Mode (Risk: `HIGH`)
>
> This pull request adds a temporary login helper function containing a hardcoded secret and a debug statement.
>
> ### Key Changes
> - Added a hardcoded API secret inside the login function
> - Added a `console.log` debug statement for tracking user logins
>
> ### Flags & Checks
> - **[SECRET]** `src/auth.ts`: Potential Secret API key (sk-*) detected in added lines (value redacted before AI analysis).
>
>   **Why it matters:** Hardcoded secrets committed to source control stay in Git history even if deleted later and are routinely harvested by automated bots. Rotate the exposed credential immediately, move it to an environment variable, and read it at runtime.
>
>   <details>
>   <summary>Suggested fix</summary>
>
>   ```ts
>   const apiKey = process.env.API_KEY;
>   if (!apiKey) {
>     throw new Error("Missing API_KEY environment variable");
>   }
>   ```
>
>   </details>
>
> **Suggested Squash Commit Title:** `feat(auth): add temporary login helper`

## Quick Start

### 1. Add Your Gemini API Key

1. Generate a free API key from [Google AI Studio](https://aistudio.google.com/).
2. In your GitHub repository, navigate to **Settings → Secrets and variables → Actions → New repository secret**.
3. Create a secret named `GEMINI_API_KEY` and paste your key.

### 2. Add the Workflow

Create `.github/workflows/pr-assistant.yml` in any repository where you want automated PR reviews:

```yaml
name: Gemini PR Assistant

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: gemini-pr-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Run Gemini PR Assistant
        uses: angeloecon/PR-Commit-Assistant@v1
        continue-on-error: true
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
          # Optional overrides:
          # review-mode: mentor        # pragmatic (default) or mentor
          # model: gemini-3.8-flash
          # fallback-model: gemini-3.5-flash-lite
          # max-diff-chars: 80000
          # ignore-patterns: "generated/**, *.svg"
          # skip-drafts: true
```

## Inputs

| Input | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `github-token` | Yes | — | GitHub token with `pull-requests: write` permission (usually `${{ secrets.GITHUB_TOKEN }}`). |
| `gemini-api-key` | No* | — | Google AI Studio Gemini API key stored as a repository secret. Automatically skipped on fork PRs without secret access; required for same-repo PRs. |
| `review-mode` | No | `pragmatic` | Review style: `pragmatic` (terse, signal-only) or `mentor` (2–3 sentence explanation + collapsible suggested fix snippet per flag). |
| `model` | No | `gemini-3.8-flash` | Primary Gemini model ID used for analysis. |
| `fallback-model` | No | `gemini-3.5-flash-lite` | Fallback model ID used if the primary model fails with transient `429`/`503` errors. |
| `max-diff-chars` | No | `80000` | Maximum diff character length sent to Gemini before truncation (minimum `200`). |
| `ignore-patterns` | No | `""` | Comma- or newline-separated glob patterns for extra files to ignore (e.g., `generated/**, *.svg`). |
| `skip-drafts` | No | `true` | Skip reviewing draft pull requests until marked ready for review. |

## Outputs

| Output | Description |
| :--- | :--- |
| `risk-level` | Estimated pull request risk level (`low`, `medium`, or `high`). |
| `flags-count` | Total number of review flags detected. |
| `has-secrets` | Whether any hardcoded secret flag was detected (`true` or `false`). |
| `suggested-commit-title` | Suggested Conventional Commits squash title. |

## Local Development

Requires Node.js 24+ (matching the GitHub Actions `node24` runtime).

```bash
# Install dependencies
npm install

# Type-check TypeScript
npm run typecheck

# Run unit tests
npm test

# Bundle dist/index.js (must be committed for GitHub Actions to run)
npm run build

# Verify committed dist/index.js matches src/
npm run check:dist
```
