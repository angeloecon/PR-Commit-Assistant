import * as core from '@actions/core';
import * as github from '@actions/github';
import { analyzeDiff, DEFAULT_FALLBACK_MODEL } from './gemini';
import { mergeFlags } from './security';
import {
  buildDiffPayload,
  findBotComment,
  formatComment,
  formatEmptyReviewComment,
  parseBooleanInput,
  parseIgnorePatterns,
  parseMaxDiffChars,
  parseReviewMode,
  shouldSkipPr
} from './review';

function isForkPullRequest(pr: Record<string, unknown>): boolean {
  const head = pr.head as { repo?: { full_name?: string; fork?: boolean } | null } | undefined;
  const base = pr.base as { repo?: { full_name?: string } | null } | undefined;
  if (!head?.repo || !base?.repo) {
    return false;
  }
  if (head.repo.full_name && base.repo.full_name) {
    return head.repo.full_name !== base.repo.full_name;
  }
  return Boolean(head.repo.fork);
}

async function upsertBotComment(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string,
  repo: string,
  issueNumber: number,
  body: string
): Promise<void> {
  const existingComments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: issueNumber
  });

  const botComment = findBotComment(existingComments);

  if (botComment) {
    try {
      await octokit.rest.issues.updateComment({
        owner,
        repo,
        comment_id: botComment.id,
        body
      });
      return;
    } catch (error) {
      const status = (error as { status?: number } | undefined)?.status;
      if (status !== 403 && status !== 404) {
        throw error;
      }
      core.warning(
        `Could not update existing bot comment #${botComment.id} (status ${status}); creating a new comment instead.`
      );
    }
  }

  await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: issueNumber,
    body
  });
}

async function writeStepSummary(markdown: string): Promise<void> {
  if (!process.env.GITHUB_STEP_SUMMARY) {
    return;
  }
  try {
    await core.summary.addRaw(markdown).write();
  } catch (error) {
    core.warning(
      `Could not write GitHub Actions step summary: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

async function run(): Promise<void> {
  try {
    const token = core.getInput('github-token', { required: true });
    const apiKey = core.getInput('gemini-api-key').trim();
    const model = core.getInput('model').trim() || 'gemini-3.8-flash';
    const fallbackModelInput = core.getInput('fallback-model').trim();
    const fallbackModel = fallbackModelInput || DEFAULT_FALLBACK_MODEL;
    const { value: reviewMode, warning: reviewModeWarning } = parseReviewMode(
      core.getInput('review-mode')
    );
    const skipDrafts = parseBooleanInput(core.getInput('skip-drafts'), true);
    const { value: maxDiffChars, warning: maxDiffWarning } = parseMaxDiffChars(
      core.getInput('max-diff-chars')
    );
    const extraIgnorePatterns = parseIgnorePatterns(core.getInput('ignore-patterns'));

    if (reviewModeWarning) {
      core.warning(reviewModeWarning);
    }
    if (maxDiffWarning) {
      core.warning(maxDiffWarning);
    }

    const pr = github.context.payload.pull_request;
    if (!pr) {
      core.info('Not a pull_request event; skipping.');
      return;
    }

    const skipReason = shouldSkipPr(
      {
        draft: Boolean(pr.draft),
        title: typeof pr.title === 'string' ? pr.title : ''
      },
      skipDrafts
    );
    if (skipReason) {
      core.info(skipReason);
      return;
    }

    if (!apiKey) {
      if (isForkPullRequest(pr)) {
        core.info(
          'Skipping Gemini PR review: GEMINI_API_KEY is unavailable for pull requests from forks.'
        );
        return;
      }
      core.setFailed(
        'Missing required input: gemini-api-key. Add GEMINI_API_KEY to your repository secrets.'
      );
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

    const payload = buildDiffPayload(files, maxDiffChars, extraIgnorePatterns, reviewMode);

    if (payload.reviewableFileCount === 0) {
      core.info('No reviewable code patches found.');
      const existingComments = await octokit.paginate(octokit.rest.issues.listComments, {
        owner,
        repo,
        issue_number: pr.number
      });
      const botComment = findBotComment(existingComments);
      if (botComment) {
        try {
          await octokit.rest.issues.updateComment({
            owner,
            repo,
            comment_id: botComment.id,
            body: formatEmptyReviewComment()
          });
        } catch (error) {
          const status = (error as { status?: number } | undefined)?.status;
          if (status !== 403 && status !== 404) {
            throw error;
          }
          core.warning(
            `Could not update stale bot comment #${botComment.id} (status ${status}).`
          );
        }
      }
      return;
    }

    const prDescription = typeof pr.body === 'string' ? pr.body : '';
    const aiReview = await analyzeDiff(apiKey, model, pr.title ?? '', payload.combinedDiff, {
      prDescription,
      reviewMode,
      fallbackModel,
      onRetry: ({ model: activeModel, attempt, delayMs, reason }) => {
        core.warning(
          `Gemini API call failed on ${activeModel} (attempt ${attempt}); retrying in ${delayMs}ms: ${reason}`
        );
      },
      onFallback: ({ fromModel, toModel, reason }) => {
        core.warning(
          `Primary model ${fromModel} failed (${reason}); falling back to ${toModel}.`
        );
      }
    });

    const mergedFlags = mergeFlags(payload.deterministicFlags, aiReview.flags);
    const hasSecrets = mergedFlags.some((f) => f.category === 'secret');
    const finalReview = {
      ...aiReview,
      riskLevel: hasSecrets ? ('high' as const) : aiReview.riskLevel,
      flags: mergedFlags
    };

    const body = formatComment(finalReview, {
      truncated: payload.truncated,
      reviewMode,
      partiallyTruncatedFile: payload.partiallyTruncatedFile,
      omittedFiles: payload.omittedFiles,
      filesWithoutPatch: payload.filesWithoutPatch
    });

    await upsertBotComment(octokit, owner, repo, pr.number, body);
    await writeStepSummary(body);

    core.setOutput('risk-level', finalReview.riskLevel);
    core.setOutput('flags-count', String(finalReview.flags.length));
    core.setOutput('has-secrets', String(hasSecrets));
    core.setOutput('suggested-commit-title', finalReview.suggestedCommitTitle);
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error));
  }
}

run();
