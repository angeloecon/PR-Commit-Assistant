import * as core from '@actions/core';
import * as github from '@actions/github';
import { analyzeDiff,type PrReviewResult } from './gemini';

const COMMENT_MARKER = '<!-- gemini-pr-assistant -->';
const IGNORED_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /^dist\//
];

function formatComment(review: PrReviewResult, truncated: boolean): string {
  const changesList = review.changes.map((item) => `- ${item}`).join('\n');
  const flagsSection =
    review.flags.length === 0
      ? 'No leftover debug code, secrets, or obvious issues detected.'
      : review.flags
          .map((f) => `- **[${f.category.toUpperCase()}]** \`${f.file}\`: ${f.message}`)
          .join('\n');

  const truncationNote = truncated
    ? '\n\n> *Note: Diff was truncated to stay within the configured character limit.*'
    : '';

  return [
    COMMENT_MARKER,
    `## Gemini PR Review (Risk: \`${review.riskLevel.toUpperCase()}\`)`,
    '',
    review.summary,
    '',
    '### Key Changes',
    changesList,
    '',
    '### Flags & Checks',
    flagsSection,
    '',
    `**Suggested Squash Commit Title:** \`${review.suggestedCommitTitle}\``,
    truncationNote
  ].join('\n');
}

async function run(): Promise<void> {
  try {
    const token = core.getInput('github-token', { required: true });
    const apiKey = core.getInput('gemini-api-key', { required: true });
    const model = core.getInput('model') || 'gemini-3.8-flash';
    const maxDiffChars = Number.parseInt(core.getInput('max-diff-chars') || '80000', 10);

    const pr = github.context.payload.pull_request;
    if (!pr) {
      core.info('Not a pull_request event; skipping.');
      return;
    }

    const octokit = github.getOctokit(token);
    const { owner, repo } = github.context.repo;

    const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: pr.number,
      per_page: 100
    });

    const patches = files
      .filter((f) => f.patch && !IGNORED_PATTERNS.some((re) => re.test(f.filename)))
      .map((f) => `### File: ${f.filename} (${f.status})\n${f.patch}`);

    if (patches.length === 0) {
      core.info('No reviewable code patches found.');
      return;
    }

    let combinedDiff = patches.join('\n\n');
    let truncated = false;
    if (combinedDiff.length > maxDiffChars) {
      combinedDiff = combinedDiff.slice(0, maxDiffChars);
      truncated = true;
    }

    const review = await analyzeDiff(apiKey, model, pr.title ?? '', combinedDiff);
    const body = formatComment(review, truncated);

    const existingComments = await octokit.paginate(octokit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: pr.number
    });
    const botComment = existingComments.find((c) => c.body?.includes(COMMENT_MARKER));

    if (botComment) {
      await octokit.rest.issues.updateComment({
        owner,
        repo,
        comment_id: botComment.id,
        body
      });
    } else {
      await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: pr.number,
        body
      });
    }
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}

run();