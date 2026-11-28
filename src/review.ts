import type { PrReviewResult, ReviewFlag } from './gemini';
import { scanAndRedactPatch } from './security';

export const COMMENT_MARKER = '<!-- gemini-pr-assistant -->';
export const DEFAULT_MAX_DIFF_CHARS = 80000;
export const MAX_COMMENT_LENGTH = 65000;

export const DEFAULT_IGNORED_PATTERNS: RegExp[] = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)bun\.lockb?$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)poetry\.lock$/,
  /(^|\/)Pipfile\.lock$/,
  /(^|\/)composer\.lock$/,
  /(^|\/)Gemfile\.lock$/,
  /(^|\/)go\.sum$/,
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /(^|\/)\.next\//,
  /(^|\/)coverage\//,
  /\.min\.(js|css)$/,
  /\.map$/,
  /\.snap$/
];

export interface PullFile {
  filename: string;
  status: string;
  patch?: string | undefined;
}

export interface DiffPayloadResult {
  combinedDiff: string;
  reviewableFileCount: number;
  truncated: boolean;
  partiallyTruncatedFile?: string | undefined;
  omittedFiles: string[];
  deterministicFlags: ReviewFlag[];
}

export interface FormatCommentOptions {
  truncated: boolean;
  partiallyTruncatedFile?: string | undefined;
  omittedFiles?: string[] | undefined;
}

export interface IssueCommentLike {
  id: number;
  body?: string | null | undefined;
  user?: {
    login?: string | undefined;
    type?: string | undefined;
  } | null | undefined;
}

export function globToRegExp(glob: string): RegExp {
  const normalized = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let regexStr = '^';
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
    i += 1;
  }

  regexStr += '$';
  return new RegExp(regexStr);
}

export function parseIgnorePatterns(rawInput: string): RegExp[] {
  return rawInput
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((pattern) => globToRegExp(pattern));
}

export function parseMaxDiffChars(rawInput: string): { value: number; warning?: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { value: DEFAULT_MAX_DIFF_CHARS };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      value: DEFAULT_MAX_DIFF_CHARS,
      warning: `Invalid max-diff-chars value "${trimmed}"; falling back to ${DEFAULT_MAX_DIFF_CHARS}.`
    };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      value: DEFAULT_MAX_DIFF_CHARS,
      warning: `Invalid max-diff-chars value "${trimmed}"; must be a positive integer. Falling back to ${DEFAULT_MAX_DIFF_CHARS}.`
    };
  }
  return { value: parsed };
}

export function shouldIgnoreFile(filename: string, extraPatterns: RegExp[] = []): boolean {
  const normalized = filename.replace(/\\/g, '/');
  return (
    DEFAULT_IGNORED_PATTERNS.some((re) => re.test(normalized)) ||
    extraPatterns.some((re) => re.test(normalized))
  );
}

export function buildDiffPayload(
  files: PullFile[],
  maxDiffChars: number,
  extraIgnorePatterns: RegExp[] = []
): DiffPayloadResult {
  const reviewableFiles = files.filter(
    (f) => Boolean(f.patch) && !shouldIgnoreFile(f.filename, extraIgnorePatterns)
  );

  const deterministicFlags: ReviewFlag[] = [];
  const includedChunks: string[] = [];
  const omittedFiles: string[] = [];
  let truncated = false;
  let partiallyTruncatedFile: string | undefined;
  let usedChars = 0;

  for (const file of reviewableFiles) {
    // Always scan every reviewable file for secrets even if the diff exceeds maxDiffChars
    const { sanitizedPatch, flags } = scanAndRedactPatch(file.filename, file.patch!);
    deterministicFlags.push(...flags);

    if (truncated) {
      omittedFiles.push(file.filename);
      continue;
    }

    const chunk = `### File: ${file.filename} (${file.status})\n${sanitizedPatch}`;
    const separatorLen = includedChunks.length > 0 ? 2 : 0;

    if (usedChars + separatorLen + chunk.length <= maxDiffChars) {
      includedChunks.push(chunk);
      usedChars += separatorLen + chunk.length;
    } else {
      truncated = true;
      const remaining = maxDiffChars - usedChars - separatorLen;
      if (remaining > 80) {
        includedChunks.push(chunk.slice(0, remaining));
        usedChars = maxDiffChars;
        partiallyTruncatedFile = file.filename;
      } else {
        omittedFiles.push(file.filename);
      }
    }
  }

  return {
    combinedDiff: includedChunks.join('\n\n'),
    reviewableFileCount: reviewableFiles.length,
    truncated,
    partiallyTruncatedFile,
    omittedFiles,
    deterministicFlags
  };
}

export function inlineCode(text: string): string {
  const singleLine = text.replace(/[\r\n]+/g, ' ').trim();
  const backtickRuns = singleLine.match(/`+/g);
  const maxRun = backtickRuns ? Math.max(...backtickRuns.map((run) => run.length)) : 0;
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding = singleLine.startsWith('`') || singleLine.endsWith('`');
  return needsPadding ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

export function formatComment(review: PrReviewResult, options: FormatCommentOptions): string {
  const changesList =
    review.changes.length === 0
      ? '- No major code changes summarized.'
      : review.changes.map((item) => `- ${item}`).join('\n');

  const flagsSection =
    review.flags.length === 0
      ? 'No leftover debug code, secrets, or obvious issues detected.'
      : review.flags
          .map((f) => `- **[${f.category.toUpperCase()}]** ${inlineCode(f.file)}: ${f.message}`)
          .join('\n');

  const notes: string[] = [];
  if (options.truncated) {
    const details: string[] = [];
    if (options.partiallyTruncatedFile) {
      details.push(`partially truncated ${inlineCode(options.partiallyTruncatedFile)}`);
    }
    if (options.omittedFiles && options.omittedFiles.length > 0) {
      const preview = options.omittedFiles.slice(0, 10).map((f) => inlineCode(f)).join(', ');
      const extraCount = options.omittedFiles.length - 10;
      const suffix = extraCount > 0 ? `, and ${extraCount} more` : '';
      details.push(`omitted ${options.omittedFiles.length} file(s): ${preview}${suffix}`);
    }
    const detailText = details.length > 0 ? ` (${details.join('; ')})` : '';
    notes.push(
      `> *Note: Diff was truncated to stay within the configured character limit${detailText}.*`
    );
  }

  const sections = [
    COMMENT_MARKER,
    `## Gemini PR Review (Risk: ${inlineCode(review.riskLevel.toUpperCase())})`,
    '',
    review.summary,
    '',
    '### Key Changes',
    changesList,
    '',
    '### Flags & Checks',
    flagsSection,
    '',
    `**Suggested Squash Commit Title:** ${inlineCode(review.suggestedCommitTitle)}`
  ];

  if (notes.length > 0) {
    sections.push('', ...notes);
  }

  const fullComment = sections.join('\n');
  if (fullComment.length <= MAX_COMMENT_LENGTH) {
    return fullComment;
  }

  const capNotice = '\n\n> *Note: Review comment was shortened to stay within GitHub limits.*';
  return fullComment.slice(0, MAX_COMMENT_LENGTH - capNotice.length) + capNotice;
}

export function formatEmptyReviewComment(): string {
  return [
    COMMENT_MARKER,
    '## Gemini PR Review',
    '',
    'No reviewable code patches were found in the latest push (all changed files were ignored or have no text diff).'
  ].join('\n');
}

export function findBotComment<T extends IssueCommentLike>(
  comments: T[],
  expectedLogin?: string
): T | undefined {
  const markedComments = comments.filter((c) => c.body?.trimStart().startsWith(COMMENT_MARKER));
  if (markedComments.length === 0) {
    return undefined;
  }

  if (expectedLogin) {
    const exactMatch = markedComments.find((c) => c.user?.login === expectedLogin);
    if (exactMatch) {
      return exactMatch;
    }
  }

  return markedComments.find(
    (c) => c.user?.login === 'github-actions[bot]' || c.user?.type === 'Bot'
  );
}
