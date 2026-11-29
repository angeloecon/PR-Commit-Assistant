import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PullFile } from './review';

export type DiffSourceMode = 'auto' | 'staged' | 'working' | 'base' | 'stdin';

export interface CollectLocalDiffOptions {
  mode: DiffSourceMode;
  baseRef?: string | undefined;
  cwd?: string | undefined;
  stdinText?: string | undefined;
}

export interface LocalDiffResult {
  scopeLabel: string;
  rawDiff: string;
  files: PullFile[];
}

const GIT_MAX_BUFFER = 25 * 1024 * 1024; // 25 MB so large lockfiles can be parsed & filtered safely
const MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024; // 2 MB cap per untracked file

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  let unquoted = trimmed;

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    unquoted = trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\\t/g, '\t')
      .replace(/\\n/g, '\n');
  }

  return unquoted.replace(/^[ab]\//, '');
}

function parseDiffGitHeaderFilename(headerLine: string): string | undefined {
  const rest = headerLine.slice('diff --git '.length).trim();
  // Match either quoted or non-whitespace a/... and b/... tokens
  const match =
    /^(?:"((?:\\.|[^"\\])*)"|(\S+))\s+(?:"((?:\\.|[^"\\])*)"|(\S+))$/.exec(rest);
  if (match) {
    const bToken = match[3] !== undefined ? `"${match[3]}"` : match[4];
    const aToken = match[1] !== undefined ? `"${match[1]}"` : match[2];
    return bToken ? unquoteGitPath(bToken) : aToken ? unquoteGitPath(aToken) : undefined;
  }

  // Fallback for unquoted paths containing spaces (e.g., "a/docs/my notes.md b/docs/my notes.md")
  if (rest.startsWith('a/')) {
    const splitMarker = ' b/';
    let searchFrom = 2;
    while (searchFrom < rest.length) {
      const idx = rest.indexOf(splitMarker, searchFrom);
      if (idx === -1) break;
      const aPath = rest.slice(2, idx);
      const bPath = rest.slice(idx + splitMarker.length);
      if (aPath === bPath) {
        return bPath;
      }
      searchFrom = idx + 1;
    }
    const lastIdx = rest.lastIndexOf(splitMarker);
    if (lastIdx !== -1) {
      return rest.slice(lastIdx + splitMarker.length);
    }
  }

  return undefined;
}

export function parseUnifiedDiff(rawDiff: string): PullFile[] {
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    return [];
  }

  const lines = normalized.split('\n');
  const blocks: string[][] = [];
  let currentBlock: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (currentBlock) {
        blocks.push(currentBlock);
      }
      currentBlock = [line];
    } else if (currentBlock) {
      currentBlock.push(line);
    }
  }
  if (currentBlock) {
    blocks.push(currentBlock);
  }

  const files: PullFile[] = [];

  for (const block of blocks) {
    const headerLine = block[0]!;
    let filename = parseDiffGitHeaderFilename(headerLine);
    let status: 'added' | 'modified' | 'removed' | 'renamed' = 'modified';
    let isBinary = false;
    let firstHunkIndex = -1;

    for (let i = 1; i < block.length; i++) {
      const line = block[i]!;
      if (line.startsWith('@@ ')) {
        firstHunkIndex = i;
        break;
      }
      if (line.startsWith('new file mode ')) {
        status = 'added';
      } else if (line.startsWith('deleted file mode ')) {
        status = 'removed';
      } else if (line.startsWith('rename to ')) {
        status = 'renamed';
        filename = unquoteGitPath(line.slice('rename to '.length));
      } else if (line.startsWith('--- ')) {
        const fromPath = line.slice(4).trim();
        if (fromPath === '/dev/null') {
          status = 'added';
        } else if (!filename) {
          filename = unquoteGitPath(fromPath);
        }
      } else if (line.startsWith('+++ ')) {
        const toPath = line.slice(4).trim();
        if (toPath === '/dev/null') {
          status = 'removed';
        } else {
          filename = unquoteGitPath(toPath);
        }
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        isBinary = true;
      }
    }

    if (!filename) {
      continue;
    }

    let patch: string | undefined;
    if (!isBinary && firstHunkIndex !== -1) {
      const hunkLines = block.slice(firstHunkIndex);
      // Trim trailing empty newline artifacts from splitting
      while (hunkLines.length > 0 && hunkLines[hunkLines.length - 1] === '') {
        hunkLines.pop();
      }
      if (hunkLines.length > 0) {
        patch = hunkLines.join('\n');
      }
    }

    files.push({ filename, status, patch });
  }

  return files;
}

function runGit(args: string[], cwd?: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function gitRefExists(ref: string, cwd?: string): boolean {
  try {
    runGit(['rev-parse', '--verify', '--quiet', ref], cwd);
    return true;
  } catch {
    return false;
  }
}

export function ensureGitRepository(cwd?: string): void {
  try {
    const inside = runGit(['rev-parse', '--is-inside-work-tree'], cwd).trim();
    if (inside !== 'true') {
      throw new Error('Current directory is not inside a Git working tree.');
    }
  } catch {
    throw new Error('Not a Git repository. Run this command inside a Git project or pipe a diff with --stdin.');
  }
}

export function detectDefaultBaseRef(cwd?: string): string | undefined {
  try {
    const originHead = runGit(
      ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
      cwd
    ).trim();
    if (originHead && gitRefExists(originHead, cwd)) {
      return originHead;
    }
  } catch {
    // Fall through to standard candidate refs
  }

  for (const candidate of ['origin/main', 'main', 'origin/master', 'master', 'HEAD~1']) {
    if (gitRefExists(candidate, cwd)) {
      return candidate;
    }
  }

  return undefined;
}

export function inferLocalTitle(cwd?: string): string {
  try {
    const subject = runGit(['log', '-1', '--pretty=%s'], cwd).trim();
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim();
    if (subject && branch && branch !== 'HEAD') {
      return `${branch}: ${subject}`;
    }
    return subject || branch || 'Local changes';
  } catch {
    return 'Local changes';
  }
}

export function buildAddedFilePatch(content: string): string | undefined {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized) {
    return undefined;
  }
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return undefined;
  }
  return `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}`;
}

export function collectUntrackedFiles(cwd?: string): PullFile[] {
  const rawList = runGit(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  const paths = rawList.split('\0').filter(Boolean);
  const rootDir = cwd ?? process.cwd();
  const files: PullFile[] = [];

  for (const relPath of paths) {
    const normalizedPath = relPath.replace(/\\/g, '/');
    const fullPath = resolve(rootDir, relPath);

    try {
      const stats = statSync(fullPath);
      if (!stats.isFile()) {
        continue;
      }
      if (stats.size > MAX_UNTRACKED_FILE_BYTES) {
        files.push({ filename: normalizedPath, status: 'added', patch: undefined });
        continue;
      }

      const buf = readFileSync(fullPath);
      const sampleLen = Math.min(buf.length, 8192);
      let isBinary = false;
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          isBinary = true;
          break;
        }
      }

      const patch = isBinary ? undefined : buildAddedFilePatch(buf.toString('utf8'));
      files.push({ filename: normalizedPath, status: 'added', patch });
    } catch {
      // Skip files that disappeared or cannot be read
    }
  }

  return files;
}

export function collectLocalDiff(options: CollectLocalDiffOptions): LocalDiffResult {
  if (options.mode === 'stdin') {
    const rawDiff = options.stdinText ?? '';
    return {
      scopeLabel: 'standard input diff',
      rawDiff,
      files: parseUnifiedDiff(rawDiff)
    };
  }

  ensureGitRepository(options.cwd);

  if (options.mode === 'staged') {
    const rawDiff = runGit(['diff', '--cached', '--no-color', '--unified=3'], options.cwd);
    return {
      scopeLabel: 'staged changes',
      rawDiff,
      files: parseUnifiedDiff(rawDiff)
    };
  }

  if (options.mode === 'working') {
    const rawDiff = runGit(['diff', '--no-color', '--unified=3'], options.cwd);
    const trackedFiles = parseUnifiedDiff(rawDiff);
    const untrackedFiles = collectUntrackedFiles(options.cwd);
    const scopeLabel =
      trackedFiles.length > 0 && untrackedFiles.length > 0
        ? 'unstaged working-tree & untracked changes'
        : untrackedFiles.length > 0
          ? 'untracked files'
          : 'unstaged working-tree changes';
    return {
      scopeLabel,
      rawDiff,
      files: [...trackedFiles, ...untrackedFiles]
    };
  }

  if (options.mode === 'base') {
    const baseRef = options.baseRef?.trim() || detectDefaultBaseRef(options.cwd);
    if (!baseRef) {
      throw new Error(
        'Could not detect a default base branch. Specify one explicitly with --base <ref> (e.g., --base main).'
      );
    }
    if (baseRef.startsWith('-')) {
      throw new Error(`Invalid --base ref "${baseRef}": Git refs cannot start with "-".`);
    }
    try {
      const rawDiff = runGit(
        ['diff', '--no-color', '--unified=3', `${baseRef}...HEAD`, '--'],
        options.cwd
      );
      return {
        scopeLabel: `commits in ${baseRef}...HEAD`,
        rawDiff,
        files: parseUnifiedDiff(rawDiff)
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to diff against base "${baseRef}": ${detail}. Try --base <branch> or --staged.`
      );
    }
  }

  // Auto mode: staged -> working tree (+ untracked) -> commits ahead of default base ref
  const stagedDiff = runGit(['diff', '--cached', '--no-color', '--unified=3'], options.cwd);
  if (stagedDiff.trim()) {
    return {
      scopeLabel: 'staged changes',
      rawDiff: stagedDiff,
      files: parseUnifiedDiff(stagedDiff)
    };
  }

  const workingDiff = runGit(['diff', '--no-color', '--unified=3'], options.cwd);
  const workingTrackedFiles = parseUnifiedDiff(workingDiff);
  const workingUntrackedFiles = collectUntrackedFiles(options.cwd);
  if (workingTrackedFiles.length > 0 || workingUntrackedFiles.length > 0) {
    const scopeLabel =
      workingTrackedFiles.length > 0 && workingUntrackedFiles.length > 0
        ? 'unstaged working-tree & untracked changes'
        : workingUntrackedFiles.length > 0
          ? 'untracked files'
          : 'unstaged working-tree changes';
    return {
      scopeLabel,
      rawDiff: workingDiff,
      files: [...workingTrackedFiles, ...workingUntrackedFiles]
    };
  }

  const defaultBase = detectDefaultBaseRef(options.cwd);
  if (defaultBase) {
    try {
      const branchDiff = runGit(
        ['diff', '--no-color', '--unified=3', `${defaultBase}...HEAD`],
        options.cwd
      );
      if (branchDiff.trim()) {
        return {
          scopeLabel: `commits in ${defaultBase}...HEAD`,
          rawDiff: branchDiff,
          files: parseUnifiedDiff(branchDiff)
        };
      }
    } catch {
      // Ignore if defaultBase has no common ancestor
    }
  }

  return {
    scopeLabel: 'working tree (no changes found)',
    rawDiff: '',
    files: []
  };
}
