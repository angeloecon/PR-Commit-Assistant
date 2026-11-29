import {
  DEFAULT_REVIEW_MODE,
  type PrReviewResult,
  type ReviewFlag,
  type ReviewMode
} from './gemini';
import { scanAndRedactPatch } from './security';

export const COMMENT_MARKER = '<!-- gemini-pr-assistant -->';
export const DEFAULT_MAX_DIFF_CHARS = 80000;
export const MIN_MAX_DIFF_CHARS = 200;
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

const BINARY_EXTENSION_REGEX =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|svg|pdf|zip|gz|tar|tgz|7z|rar|woff2?|ttf|eot|otf|mp4|webm|mov|mp3|wav|ogg|exe|dll|so|dylib|bin|class|jar|wasm)$/i;

const SKIP_TITLE_REGEX = /\[(?:skip\s+ai|ai\s+skip|skip\s+gemini|gemini\s+skip)\]/i;

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  py: 'python',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  go: 'go',
  rs: 'rust',
  cs: 'csharp',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  c: 'c',
  h: 'c',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  yml: 'yaml',
  yaml: 'yaml',
  json: 'json',
  sql: 'sql',
  html: 'html',
  css: 'css',
  scss: 'scss'
};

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
  filesWithoutPatch: string[];
  deterministicFlags: ReviewFlag[];
}

export interface FormatCommentOptions {
  truncated: boolean;
  reviewMode?: ReviewMode | undefined;
  partiallyTruncatedFile?: string | undefined;
  omittedFiles?: string[] | undefined;
  filesWithoutPatch?: string[] | undefined;
}

export interface IssueCommentLike {
  id: number;
  body?: string | null | undefined;
  user?: {
    login?: string | undefined;
    type?: string | undefined;
  } | null | undefined;
}

export function parseReviewMode(rawInput: string): { value: ReviewMode; warning?: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { value: DEFAULT_REVIEW_MODE };
  }
  const normalized = trimmed.toLowerCase();
  if (normalized === 'pragmatic' || normalized === 'mentor') {
    return { value: normalized };
  }
  return {
    value: DEFAULT_REVIEW_MODE,
    warning: `Invalid review-mode value "${trimmed}"; expected "pragmatic" or "mentor". Falling back to "${DEFAULT_REVIEW_MODE}".`
  };
}

export function parseBooleanInput(rawInput: string, defaultValue: boolean): boolean {
  const normalized = rawInput.trim().toLowerCase();
  if (!normalized) {
    return defaultValue;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  return defaultValue;
}

export function shouldSkipPr(
  pr: { draft?: boolean | undefined; title?: string | undefined },
  skipDrafts: boolean
): string | undefined {
  if (skipDrafts && pr.draft) {
    return 'Skipping Gemini PR review: pull request is marked as draft (set skip-drafts: false to review drafts).';
  }
  if (pr.title && SKIP_TITLE_REGEX.test(pr.title)) {
    return 'Skipping Gemini PR review: PR title contains a skip directive ([skip ai] / [skip gemini]).';
  }
  return undefined;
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
  if (parsed < MIN_MAX_DIFF_CHARS) {
    return {
      value: MIN_MAX_DIFF_CHARS,
      warning: `max-diff-chars value ${parsed} is below minimum ${MIN_MAX_DIFF_CHARS}; clamping to ${MIN_MAX_DIFF_CHARS}.`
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
  extraIgnorePatterns: RegExp[] = [],
  reviewMode: ReviewMode = DEFAULT_REVIEW_MODE
): DiffPayloadResult {
  const nonIgnoredFiles = files.filter((f) => !shouldIgnoreFile(f.filename, extraIgnorePatterns));
  const reviewableFiles = nonIgnoredFiles.filter((f) => Boolean(f.patch));
  const filesWithoutPatch = nonIgnoredFiles
    .filter((f) => !f.patch && !BINARY_EXTENSION_REGEX.test(f.filename))
    .map((f) => f.filename);

  const deterministicFlags: ReviewFlag[] = [];
  const includedChunks: string[] = [];
  const omittedFiles: string[] = [];
  let truncated = false;
  let partiallyTruncatedFile: string | undefined;
  let usedChars = 0;

  for (const file of reviewableFiles) {
    // Always scan every reviewable file for secrets even if the diff exceeds maxDiffChars
    const { sanitizedPatch, flags } = scanAndRedactPatch(file.filename, file.patch!, reviewMode);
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
      if (remaining > 80 || includedChunks.length === 0) {
        includedChunks.push(chunk.slice(0, Math.max(0, remaining)));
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
    filesWithoutPatch,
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

export function inferCodeLanguage(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return '';
  }
  const ext = base.slice(dotIdx + 1).toLowerCase();
  return EXTENSION_LANGUAGE_MAP[ext] ?? '';
}

export function codeBlock(code: string, language = ''): string {
  const normalized = code.replace(/\r\n/g, '\n').trim();
  const backtickRuns = normalized.match(/`+/g);
  const maxRun = backtickRuns ? Math.max(...backtickRuns.map((run) => run.length)) : 0;
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}${language}\n${normalized}\n${fence}`;
}

function formatFileListPreview(files: string[], limit = 10): string {
  const preview = files
    .slice(0, limit)
    .map((f) => inlineCode(f))
    .join(', ');
  const extraCount = files.length - limit;
  const suffix = extraCount > 0 ? `, and ${extraCount} more` : '';
  return `${preview}${suffix}`;
}

function normalizeSingleLine(text: string): string {
  return text.replace(/\r?\n+/g, ' ').trim();
}

function formatFlagItem(flag: ReviewFlag, reviewMode: ReviewMode): string {
  const header = `- **[${flag.category.toUpperCase()}]** ${inlineCode(flag.file)}: ${normalizeSingleLine(flag.message)}`;
  if (reviewMode !== 'mentor' || (!flag.explanation && !flag.suggestedFix)) {
    return header;
  }

  const parts = [header];
  if (flag.explanation) {
    parts.push(`  **Why it matters:** ${normalizeSingleLine(flag.explanation)}`);
  }
  if (flag.suggestedFix) {
    const lang = inferCodeLanguage(flag.file);
    const indentedBlock = codeBlock(flag.suggestedFix, lang)
      .split('\n')
      .map((line) => `  ${line}`)
      .join('\n');
    parts.push(
      ['  <details>', '  <summary>Suggested fix</summary>', '', indentedBlock, '', '  </details>'].join(
        '\n'
      )
    );
  }

  return parts.join('\n\n');
}

export function formatComment(review: PrReviewResult, options: FormatCommentOptions): string {
  const reviewMode: ReviewMode = options.reviewMode ?? DEFAULT_REVIEW_MODE;
  const changesList =
    review.changes.length === 0
      ? '- No major code changes summarized.'
      : review.changes.map((item) => `- ${item}`).join('\n');

  const flagsSection =
    review.flags.length === 0
      ? 'No leftover debug code, secrets, or obvious issues detected.'
      : review.flags
          .map((f) => formatFlagItem(f, reviewMode))
          .join(reviewMode === 'mentor' ? '\n\n' : '\n');

  const notes: string[] = [];
  if (options.truncated) {
    const details: string[] = [];
    if (options.partiallyTruncatedFile) {
      details.push(`partially truncated ${inlineCode(options.partiallyTruncatedFile)}`);
    }
    if (options.omittedFiles && options.omittedFiles.length > 0) {
      details.push(
        `omitted ${options.omittedFiles.length} file(s): ${formatFileListPreview(options.omittedFiles)}`
      );
    }
    const detailText = details.length > 0 ? ` (${details.join('; ')})` : '';
    notes.push(
      `> *Note: Diff was truncated to stay within the configured character limit${detailText}.*`
    );
  }

  if (options.filesWithoutPatch && options.filesWithoutPatch.length > 0) {
    notes.push(
      `> *Note: GitHub omitted text patches for ${options.filesWithoutPatch.length} large/non-text file(s): ${formatFileListPreview(options.filesWithoutPatch)}.*`
    );
  }

  const heading =
    reviewMode === 'mentor'
      ? `## Gemini PR Review — Mentor Mode (Risk: ${inlineCode(review.riskLevel.toUpperCase())})`
      : `## Gemini PR Review (Risk: ${inlineCode(review.riskLevel.toUpperCase())})`;

  const sections = [
    COMMENT_MARKER,
    heading,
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
  const reserveForClosures = 48;
  let clipped = fullComment.slice(
    0,
    Math.max(0, MAX_COMMENT_LENGTH - capNotice.length - reserveForClosures)
  );

  // Close any unclosed fenced code block or <details> tag if truncation cut inside one
  const fenceLines = clipped.match(/^[ \t]*`{3,}/gm) ?? [];
  if (fenceLines.length % 2 === 1) {
    const lastFence = fenceLines[fenceLines.length - 1]!.trim();
    clipped += `\n  ${lastFence}`;
  }
  const openDetails = (clipped.match(/<details>/gi) ?? []).length;
  const closeDetails = (clipped.match(/<\/details>/gi) ?? []).length;
  if (openDetails > closeDetails) {
    clipped += '\n\n  </details>';
  }

  return clipped + capNotice;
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
