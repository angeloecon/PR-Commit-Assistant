import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pkg from '../package.json';
import {
  analyzeDiff,
  DEFAULT_FALLBACK_MODEL,
  type PrReviewResult,
  type ReviewMode
} from './gemini';
import { collectLocalDiff, inferLocalTitle, type DiffSourceMode } from './git';
import {
  buildDiffPayload,
  parseIgnorePatterns,
  parseMaxDiffChars,
  parseReviewMode
} from './review';
import { mergeFlags } from './security';

export type RiskLevel = PrReviewResult['riskLevel'];

export interface ParsedCliArgs {
  diffSource: DiffSourceMode;
  baseRef?: string | undefined;
  reviewModeInput: string;
  model: string;
  fallbackModel: string;
  maxDiffCharsInput: string;
  ignoreInput: string;
  title?: string | undefined;
  offlineSecretsOnly: boolean;
  failOnSecret: boolean;
  failOnRisk?: RiskLevel | undefined;
  json: boolean;
  noColor: boolean;
  help: boolean;
  version: boolean;
}

export interface ExitGateResult {
  exitCode: 0 | 2;
  reasons: string[];
}

export interface SpinnerStreamLike {
  isTTY?: boolean | undefined;
  write(chunk: string): boolean;
}

export interface TerminalSpinner {
  start(message: string): void;
  update(message: string): void;
  logWarning(message: string): void;
  stop(): void;
}

export interface FormatTerminalOptions {
  scopeLabel: string;
  reviewMode: ReviewMode;
  truncated: boolean;
  partiallyTruncatedFile?: string | undefined;
  omittedFiles?: string[] | undefined;
  filesWithoutPatch?: string[] | undefined;
  useColor: boolean;
  offlineOnly?: boolean | undefined;
  gateReasons?: string[] | undefined;
}

const RISK_RANK: Record<RiskLevel, number> = {
  low: 1,
  medium: 2,
  high: 3
};

export const CLI_VERSION = pkg.version;

export const CLI_HELP_TEXT = `Gemini PR & Commit Assistant CLI (v${CLI_VERSION})

Review local git diffs in your terminal before committing or pushing.

Usage:
  pr-gemini-assistant [options]
  npm run review -- [options]

Diff Source (default: auto — staged -> working tree -> commits vs base):
  -s, --staged               Review staged changes (ideal for pre-commit)
  -w, --working              Review unstaged working-tree changes
  -b, --base <ref>           Review commits in <ref>...HEAD (e.g., main, origin/main)
      --stdin                Read a unified git diff from standard input

Review Options:
  -m, --mode <mode>          pragmatic (default) or mentor
      --model <id>           Primary Gemini model (default: $GEMINI_MODEL or gemini-3.8-flash)
      --fallback-model <id>  Fallback Gemini model (default: ${DEFAULT_FALLBACK_MODEL})
      --max-diff-chars <n>   Max diff chars sent to Gemini (default: 80000)
      --ignore <globs>       Extra comma-separated ignore globs (e.g., "generated/**, *.svg")
      --title <text>         Optional change/PR title context
      --offline-secrets-only Run local deterministic secret scanner only (0 API calls)

Output & Hook Gates:
      --fail-on-secret       Exit with code 2 if any [SECRET] flag is detected
      --fail-on-risk <lvl>   Exit with code 2 if risk >= low | medium | high
      --json                 Print machine-readable JSON output
      --no-color             Disable ANSI colors (also respects NO_COLOR)
  -h, --help                 Show this help message
  -v, --version              Show CLI version

Examples:
  npm run review -- --staged --mode mentor
  npm run review -- --base origin/main --fail-on-secret
  npm run review -- --staged --offline-secrets-only --fail-on-secret
  git diff main...HEAD | npx pr-gemini-assistant --stdin --mode mentor`;

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ParsedCliArgs {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      staged: { type: 'boolean', short: 's', default: false },
      working: { type: 'boolean', short: 'w', default: false },
      base: { type: 'string', short: 'b' },
      stdin: { type: 'boolean', default: false },
      mode: { type: 'string', short: 'm', default: '' },
      model: { type: 'string' },
      'fallback-model': { type: 'string' },
      'max-diff-chars': { type: 'string', default: '' },
      ignore: { type: 'string', default: '' },
      title: { type: 'string' },
      'offline-secrets-only': { type: 'boolean', default: false },
      'fail-on-secret': { type: 'boolean', default: false },
      'fail-on-risk': { type: 'string' },
      json: { type: 'boolean', default: false },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false }
    }
  });

  const selectedSources: DiffSourceMode[] = [];
  if (values.staged) selectedSources.push('staged');
  if (values.working) selectedSources.push('working');
  if (values.base !== undefined) selectedSources.push('base');
  if (values.stdin) selectedSources.push('stdin');

  if (selectedSources.length > 1) {
    throw new Error(
      `Conflicting diff source flags (${selectedSources.map((s) => `--${s}`).join(', ')}). Choose only one.`
    );
  }

  if (values.base !== undefined) {
    const trimmedBase = values.base.trim();
    if (!trimmedBase) {
      throw new Error('Invalid --base value: base ref cannot be empty.');
    }
    if (trimmedBase.startsWith('-')) {
      throw new Error(`Invalid --base ref "${trimmedBase}": Git refs cannot start with "-".`);
    }
  }

  let failOnRisk: RiskLevel | undefined;
  if (values['fail-on-risk'] !== undefined) {
    const normalized = values['fail-on-risk'].trim().toLowerCase();
    if (normalized !== 'low' && normalized !== 'medium' && normalized !== 'high') {
      throw new Error(
        `Invalid --fail-on-risk value "${values['fail-on-risk']}". Expected "low", "medium", or "high".`
      );
    }
    failOnRisk = normalized;
  }

  const diffSource: DiffSourceMode = selectedSources[0] ?? 'auto';
  const model =
    values.model?.trim() || env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash';
  const fallbackModel = values['fallback-model']?.trim() || DEFAULT_FALLBACK_MODEL;

  return {
    diffSource,
    baseRef: values.base,
    reviewModeInput: values.mode ?? '',
    model,
    fallbackModel,
    maxDiffCharsInput: values['max-diff-chars'] ?? '',
    ignoreInput: values.ignore ?? '',
    title: values.title,
    offlineSecretsOnly: Boolean(values['offline-secrets-only']),
    failOnSecret: Boolean(values['fail-on-secret']),
    failOnRisk,
    json: Boolean(values.json),
    noColor: Boolean(values['no-color']) || Boolean(env.NO_COLOR),
    help: Boolean(values.help),
    version: Boolean(values.version)
  };
}

export function evaluateExitCode(
  review: PrReviewResult,
  gates: { failOnSecret: boolean; failOnRisk?: RiskLevel | undefined }
): ExitGateResult {
  const reasons: string[] = [];
  const hasSecrets = review.flags.some((f) => f.category === 'secret');

  if (gates.failOnSecret && hasSecrets) {
    reasons.push('Hardcoded secret detected (--fail-on-secret).');
  }

  if (gates.failOnRisk && RISK_RANK[review.riskLevel] >= RISK_RANK[gates.failOnRisk]) {
    reasons.push(
      `Risk level "${review.riskLevel}" meets/exceeds threshold "${gates.failOnRisk}" (--fail-on-risk).`
    );
  }

  return {
    exitCode: reasons.length > 0 ? 2 : 0,
    reasons
  };
}

function paint(code: string, text: string, useColor: boolean): string {
  return useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function createTerminalSpinner(options: {
  enabled: boolean;
  useColor: boolean;
  stream?: SpinnerStreamLike;
  intervalMs?: number;
  now?: () => number;
}): TerminalSpinner {
  const stream = options.stream ?? process.stderr;
  const isInteractive = options.enabled && Boolean(stream.isTTY);
  const frames = options.useColor
    ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    : ['|', '/', '-', '\\'];
  const intervalMs = options.intervalMs ?? 100;
  const now = options.now ?? Date.now;

  let timer: ReturnType<typeof setInterval> | undefined;
  let active = false;
  let frameIndex = 0;
  let currentMessage = '';
  let startedAt = 0;

  const render = () => {
    const elapsedSec = Math.max(0, Math.floor((now() - startedAt) / 1000));
    const frame = paint('36', frames[frameIndex % frames.length]!, options.useColor);
    const elapsed = paint('2', `(${elapsedSec}s)`, options.useColor);
    stream.write(`\r\x1b[2K${frame} ${currentMessage} ${elapsed}`);
    frameIndex++;
  };

  const clearLine = () => {
    if (isInteractive) {
      stream.write('\r\x1b[2K');
    }
  };

  return {
    start(message: string) {
      currentMessage = message;
      startedAt = now();
      frameIndex = 0;
      if (!isInteractive) {
        return;
      }
      active = true;
      render();
      timer = setInterval(render, intervalMs);
      timer.unref?.();
    },
    update(message: string) {
      currentMessage = message;
      if (isInteractive && active) {
        render();
      }
    },
    logWarning(message: string) {
      if (!isInteractive) {
        stream.write(`${message}\n`);
        return;
      }
      clearLine();
      stream.write(`${paint('33', message, options.useColor)}\n`);
      if (active) {
        render();
      }
    },
    stop() {
      if (!active) {
        return;
      }
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      clearLine();
    }
  };
}

function formatRiskBadge(risk: RiskLevel, useColor: boolean): string {
  const label = risk.toUpperCase();
  if (risk === 'high') return paint('1;31', label, useColor);
  if (risk === 'medium') return paint('1;33', label, useColor);
  return paint('1;32', label, useColor);
}

function formatCategoryBadge(category: PrReviewResult['flags'][number]['category'], useColor: boolean): string {
  const tag = `[${category.toUpperCase()}]`;
  if (category === 'secret') return paint('1;31', tag, useColor);
  if (category === 'bug') return paint('1;33', tag, useColor);
  if (category === 'debug') return paint('1;36', tag, useColor);
  return paint('1;35', tag, useColor);
}

export function formatTerminalReport(
  review: PrReviewResult,
  options: FormatTerminalOptions
): string {
  const c = options.useColor;
  const modeTag = options.offlineOnly
    ? ' (Offline Secret Scan)'
    : options.reviewMode === 'mentor'
      ? ' (Mentor Mode)'
      : '';

  const lines: string[] = [
    `${paint('1', `Gemini PR Review${modeTag}`, c)}  |  Risk: ${formatRiskBadge(review.riskLevel, c)}`,
    paint('2', `Scope: ${options.scopeLabel}`, c),
    '',
    review.summary
  ];

  if (review.changes.length > 0) {
    lines.push('', paint('1', 'Key Changes:', c));
    for (const change of review.changes) {
      lines.push(`  - ${change}`);
    }
  }

  lines.push('', paint('1', 'Flags & Checks:', c));
  if (review.flags.length === 0) {
    lines.push(paint('32', '  No leftover debug code, secrets, or obvious issues detected.', c));
  } else {
    for (const flag of review.flags) {
      lines.push(
        `  - ${formatCategoryBadge(flag.category, c)} ${paint('1', flag.file, c)}: ${flag.message}`
      );
      if (options.reviewMode === 'mentor' && flag.explanation) {
        lines.push(`    ${paint('36', 'Why it matters:', c)} ${flag.explanation}`);
      }
      if (options.reviewMode === 'mentor' && flag.suggestedFix) {
        lines.push(`    ${paint('32', 'Suggested fix:', c)}`);
        for (const fixLine of flag.suggestedFix.replace(/\r\n/g, '\n').split('\n')) {
          lines.push(`      ${fixLine}`);
        }
      }
    }
  }

  if (!options.offlineOnly && review.suggestedCommitTitle) {
    lines.push(
      '',
      `${paint('1', 'Suggested Commit Title:', c)} ${paint('36', review.suggestedCommitTitle, c)}`
    );
  }

  if (options.truncated) {
    const details: string[] = [];
    if (options.partiallyTruncatedFile) {
      details.push(`partially truncated ${options.partiallyTruncatedFile}`);
    }
    if (options.omittedFiles && options.omittedFiles.length > 0) {
      details.push(`omitted ${options.omittedFiles.length} file(s): ${options.omittedFiles.join(', ')}`);
    }
    const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
    lines.push('', paint('33', `Note: Diff was truncated to fit max-diff-chars${suffix}.`, c));
  }

  if (options.filesWithoutPatch && options.filesWithoutPatch.length > 0) {
    lines.push(
      '',
      paint(
        '33',
        `Note: Skipped ${options.filesWithoutPatch.length} file(s) without text patches: ${options.filesWithoutPatch.join(', ')}.`,
        c
      )
    );
  }

  if (options.gateReasons && options.gateReasons.length > 0) {
    lines.push('', paint('1;31', 'Blocked by CLI gate:', c));
    for (const reason of options.gateReasons) {
      lines.push(`  - ${paint('31', reason, c)}`);
    }
  }

  return lines.join('\n');
}

export function loadLocalEnvIfPresent(cwd = process.cwd()): void {
  if (process.env.GEMINI_API_KEY?.trim()) {
    return;
  }
  const envPath = resolve(cwd, '.env');
  if (!existsSync(envPath)) {
    return;
  }
  const procWithLoadEnv = process as NodeJS.Process & {
    loadEnvFile?: (path?: string) => void;
  };
  if (typeof procWithLoadEnv.loadEnvFile === 'function') {
    try {
      procWithLoadEnv.loadEnvFile(envPath);
      return;
    } catch {
      // Fall through to simple parser if loadEnvFile fails
    }
  }

  const content = readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv: string[]): Promise<number> {
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    console.error('Run with --help to see available options.');
    return 1;
  }

  if (args.help) {
    console.log(CLI_HELP_TEXT);
    return 0;
  }
  if (args.version) {
    console.log(CLI_VERSION);
    return 0;
  }

  const { value: reviewMode, warning: reviewModeWarning } = parseReviewMode(args.reviewModeInput);
  const { value: maxDiffChars, warning: maxDiffWarning } = parseMaxDiffChars(
    args.maxDiffCharsInput
  );
  const extraIgnorePatterns = parseIgnorePatterns(args.ignoreInput);

  if (reviewModeWarning) {
    console.error(`Warning: ${reviewModeWarning}`);
  }
  if (maxDiffWarning) {
    console.error(`Warning: ${maxDiffWarning}`);
  }

  const effectiveSource: DiffSourceMode = args.diffSource;

  let diffResult;
  try {
    const stdinText = effectiveSource === 'stdin' ? await readStdinText() : undefined;
    diffResult = collectLocalDiff({
      mode: effectiveSource,
      baseRef: args.baseRef,
      stdinText
    });
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const payload = buildDiffPayload(
    diffResult.files,
    maxDiffChars,
    extraIgnorePatterns,
    reviewMode
  );

  if (payload.reviewableFileCount === 0) {
    if (args.json) {
      console.log(
        JSON.stringify(
          {
            scope: diffResult.scopeLabel,
            reviewableFileCount: 0,
            review: null
          },
          null,
          2
        )
      );
    } else {
      console.log(`No reviewable code changes found (${diffResult.scopeLabel}).`);
    }
    return 0;
  }

  let finalReview: PrReviewResult;

  if (args.offlineSecretsOnly) {
    const hasSecrets = payload.deterministicFlags.length > 0;
    finalReview = {
      summary: hasSecrets
        ? `Offline secret scan flagged ${payload.deterministicFlags.length} potential secret(s) across ${payload.reviewableFileCount} reviewable file(s).`
        : `Offline secret scan checked ${payload.reviewableFileCount} reviewable file(s) and found no hardcoded secrets.`,
      changes: [],
      riskLevel: hasSecrets ? 'high' : 'low',
      suggestedCommitTitle: '',
      flags: payload.deterministicFlags
    };
  } else {
    loadLocalEnvIfPresent();
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      console.error(
        'Error: Missing GEMINI_API_KEY. Set GEMINI_API_KEY in your environment or .env file, or pass --offline-secrets-only.'
      );
      return 1;
    }

    const title =
      args.title?.trim() ||
      (effectiveSource === 'stdin' ? 'Piped git diff' : inferLocalTitle());

    const spinner = createTerminalSpinner({
      enabled: !args.json,
      useColor: !args.noColor && Boolean(process.stderr.isTTY)
    });

    spinner.start(
      `Reviewing ${payload.reviewableFileCount} file(s) with ${args.model}...`
    );

    try {
      const aiReview = await analyzeDiff(apiKey, args.model, title, payload.combinedDiff, {
        reviewMode,
        fallbackModel: args.fallbackModel,
        onRetry: ({ model: activeModel, attempt, delayMs, reason }) => {
          const seconds = (delayMs / 1000).toFixed(1);
          spinner.logWarning(
            `Warning: Gemini API failed on ${activeModel} (attempt ${attempt}); retrying in ${seconds}s: ${reason}`
          );
          spinner.update(`Retrying ${activeModel} (attempt ${attempt}) in ${seconds}s...`);
        },
        onFallback: ({ fromModel, toModel, reason }) => {
          spinner.logWarning(
            `Warning: Primary model ${fromModel} failed (${reason}); falling back to ${toModel}.`
          );
          spinner.update(`Waiting for fallback model ${toModel}...`);
        }
      });

      spinner.stop();

      const mergedFlags = mergeFlags(payload.deterministicFlags, aiReview.flags);
      const hasSecrets = mergedFlags.some((f) => f.category === 'secret');
      finalReview = {
        ...aiReview,
        riskLevel: hasSecrets ? 'high' : aiReview.riskLevel,
        flags: mergedFlags
      };
    } catch (error) {
      spinner.stop();
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    } finally {
      spinner.stop();
    }
  }

  const gateResult = evaluateExitCode(finalReview, {
    failOnSecret: args.failOnSecret,
    failOnRisk: args.failOnRisk
  });

  const effectiveTruncated = args.offlineSecretsOnly ? false : payload.truncated;
  const effectivePartiallyTruncatedFile = args.offlineSecretsOnly
    ? undefined
    : payload.partiallyTruncatedFile;
  const effectiveOmittedFiles = args.offlineSecretsOnly ? [] : payload.omittedFiles;

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          scope: diffResult.scopeLabel,
          reviewMode,
          offlineOnly: args.offlineSecretsOnly,
          truncated: effectiveTruncated,
          omittedFiles: effectiveOmittedFiles,
          filesWithoutPatch: payload.filesWithoutPatch,
          blocked: gateResult.exitCode !== 0,
          gateReasons: gateResult.reasons,
          review: finalReview
        },
        null,
        2
      )
    );
  } else {
    const useColor = !args.noColor && Boolean(process.stdout.isTTY);
    console.log(
      formatTerminalReport(finalReview, {
        scopeLabel: diffResult.scopeLabel,
        reviewMode,
        truncated: effectiveTruncated,
        partiallyTruncatedFile: effectivePartiallyTruncatedFile,
        omittedFiles: effectiveOmittedFiles,
        filesWithoutPatch: payload.filesWithoutPatch,
        useColor,
        offlineOnly: args.offlineSecretsOnly,
        gateReasons: gateResult.reasons
      })
    );
  }

  return gateResult.exitCode;
}
