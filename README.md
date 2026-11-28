# Gemini PR & Commit Assistant

A lightweight TypeScript GitHub Action powered by the Google Gemini API (`@google/genai`) that automatically reviews pull request diffs, flags leftover debug code or hardcoded secrets, estimates regression risk, and suggests a clean Conventional Commit title.

## Features

- **Structured PR Summaries:** Generates a high-level summary and bulleted breakdown of key code changes using strict JSON schema enforcement.
- **Automated Safety Checks:** Flags hardcoded secrets/tokens, leftover `console.log`/debug statements, and obvious logic bugs.
- **Conventional Commit Suggestions:** Recommends a clean squash-merge commit title based on the actual diff.
- **Zero Thread Spam:** Updates a single pinned bot comment on subsequent pushes to the same pull request.
- **Resilient API Handling:** Includes retry with exponential backoff and model fallback for transient `429`/`503` rate or capacity spikes.
- **Noise Filtering:** Automatically ignores lockfiles (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`) and compiled `dist/` bundles.

## Example Output

> ## Gemini PR Review (Risk: `HIGH`)
>
> This pull request adds a temporary login helper function containing a hardcoded secret and a debug statement.
>
> ### Key Changes
> - Added a hardcoded API secret inside the login function
> - Added a `console.log` debug statement for tracking user logins
>
> ### Flags & Checks
> - **[SECRET]** `src/auth.ts`: Hardcoded API secret detected in source code.
> - **[DEBUG]** `src/auth.ts`: Leftover `console.log` statement found.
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
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - name: Run Gemini PR Assistant
        uses: YOUR-USERNAME/pr-gemini-assistant@v1
        with:
          github-token: \${{ secrets.GITHUB_TOKEN }}
          gemini-api-key: \${{ secrets.GEMINI_API_KEY }}
          # Optional overrides:
          # model: gemini-3.8-flash
          # max-diff-chars: 80000

```

## Inputs

| Input | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `github-token` | Yes | — | GitHub token with `pull-requests: write` permission (usually `${{ secrets.GITHUB_TOKEN }}`). |
| `gemini-api-key` | Yes | — | Google AI Studio Gemini API key stored as a repository secret. |
| `model` | No | `gemini-3.8-flash` | Gemini model ID used for analysis (e.g., `gemini-3.8-flash` or `gemini-3.5-flash-lite`). |
| `max-diff-chars` | No | `80000` | Maximum diff character length sent to Gemini before truncation. |

## Local Development
Requires Node.js 24+ (matching the GitHub Actions node24 runtime).

```
# Install dependencies
npm install

# Type-check TypeScript
npm run typecheck

# Bundle dist/index.js (must be committed for GitHub Actions to run)
npm run build
```