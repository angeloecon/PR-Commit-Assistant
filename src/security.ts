import type { ReviewFlag, ReviewMode } from './gemini';

interface SecretPattern {
  name: string;
  regex: RegExp;
}

const SPECIFIC_SECRET_PATTERNS: SecretPattern[] = [
  {
    name: 'Google API key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g
  },
  {
    name: 'AWS access key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/g
  },
  {
    name: 'GitHub token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g
  },
  {
    name: 'Slack token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g
  },
  {
    name: 'Secret API key (sk-*)',
    regex: /\bsk-(?:live|test|proj)?-?[0-9A-Za-z_-]{8,}\b/g
  },
  {
    name: 'Private key block',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g
  }
];

const GENERIC_ASSIGNMENT_REGEX =
  /\b(api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db[_-]?password|password)\b(\s*[:=]\s*)(['"`])([^'"`\r\n]{8,})\3/gi;

const PLACEHOLDER_REGEX =
  /^(?:your[_-]?|example|sample|dummy|fake|test[_-]?placeholder|changeme|replace[_-]?me|insert[_-]?here|todo|<[^>]+>|\$\{\{.*\}\}|\*{4,}|x{4,}|REDACTED)/i;

const REDACTED_TOKEN = '[REDACTED_SECRET]';

export interface ScanPatchResult {
  sanitizedPatch: string;
  flags: ReviewFlag[];
}

function buildSecretMentorGuidance(filename: string): {
  explanation: string;
  suggestedFix: string;
} {
  const lower = filename.toLowerCase();
  let suggestedFix: string;

  if (lower.endsWith('.py')) {
    suggestedFix = [
      'import os',
      '',
      'api_key = os.environ.get("API_KEY")',
      'if not api_key:',
      '    raise RuntimeError("Missing API_KEY environment variable")'
    ].join('\n');
  } else if (lower.endsWith('.go')) {
    suggestedFix = [
      'apiKey := os.Getenv("API_KEY")',
      'if apiKey == "" {',
      '    return errors.New("missing API_KEY environment variable")',
      '}'
    ].join('\n');
  } else if (lower.endsWith('.java')) {
    suggestedFix = [
      'String apiKey = System.getenv("API_KEY");',
      'if (apiKey == null || apiKey.isBlank()) {',
      '    throw new IllegalStateException("Missing API_KEY environment variable");',
      '}'
    ].join('\n');
  } else {
    suggestedFix = [
      'const apiKey = process.env.API_KEY;',
      'if (!apiKey) {',
      '  throw new Error("Missing API_KEY environment variable");',
      '}'
    ].join('\n');
  }

  return {
    explanation:
      'Hardcoded secrets committed to source control stay in Git history even if deleted later and are routinely harvested by automated bots. Rotate the exposed credential immediately, move it to an environment variable (such as a gitignored .env file locally or GitHub Actions Secrets in CI), and read it at runtime.',
    suggestedFix
  };
}

export function scanAndRedactPatch(
  filename: string,
  patch: string,
  reviewMode: ReviewMode = 'pragmatic'
): ScanPatchResult {
  const detectedTypes = new Set<string>();
  const lines = patch.split('\n');

  const sanitizedLines = lines.map((line) => {
    // Only scan added lines (ignore diff headers like +++ b/file and removed/context lines)
    if (!line.startsWith('+') || line.startsWith('+++')) {
      return line;
    }

    let sanitizedLine = line;

    for (const pattern of SPECIFIC_SECRET_PATTERNS) {
      pattern.regex.lastIndex = 0;
      if (pattern.regex.test(sanitizedLine)) {
        detectedTypes.add(pattern.name);
        pattern.regex.lastIndex = 0;
        sanitizedLine = sanitizedLine.replace(pattern.regex, REDACTED_TOKEN);
      }
    }

    GENERIC_ASSIGNMENT_REGEX.lastIndex = 0;
    sanitizedLine = sanitizedLine.replace(
      GENERIC_ASSIGNMENT_REGEX,
      (fullMatch, keyName: string, separator: string, quote: string, value: string) => {
        const trimmedValue = value.trim();
        if (
          trimmedValue === REDACTED_TOKEN ||
          PLACEHOLDER_REGEX.test(trimmedValue) ||
          trimmedValue.includes('process.env') ||
          trimmedValue.startsWith('$')
        ) {
          return fullMatch;
        }
        detectedTypes.add(`Hardcoded ${keyName}`);
        return `${keyName}${separator}${quote}${REDACTED_TOKEN}${quote}`;
      }
    );

    return sanitizedLine;
  });

  const mentorGuidance = reviewMode === 'mentor' ? buildSecretMentorGuidance(filename) : undefined;
  const flags: ReviewFlag[] = Array.from(detectedTypes).map((secretType) => {
    const base: ReviewFlag = {
      file: filename,
      category: 'secret',
      message: `Potential ${secretType} detected in added lines (value redacted before AI analysis).`
    };
    if (mentorGuidance) {
      base.explanation = mentorGuidance.explanation;
      base.suggestedFix = mentorGuidance.suggestedFix;
    }
    return base;
  });

  return {
    sanitizedPatch: sanitizedLines.join('\n'),
    flags
  };
}

export function mergeFlags(deterministicFlags: ReviewFlag[], aiFlags: ReviewFlag[]): ReviewFlag[] {
  const merged: ReviewFlag[] = [...deterministicFlags];
  const deterministicSecretFiles = new Set(
    deterministicFlags.filter((f) => f.category === 'secret').map((f) => f.file)
  );
  const seen = new Set(
    merged.map((f) => `${f.file}::${f.category}::${f.message.trim().toLowerCase()}`)
  );

  for (const flag of aiFlags) {
    // Avoid duplicating a generic AI secret notice when our local scanner already flagged a secret in the same file
    if (
      flag.category === 'secret' &&
      deterministicSecretFiles.has(flag.file) &&
      flag.message.toLowerCase().includes('redacted')
    ) {
      continue;
    }

    const key = `${flag.file}::${flag.category}::${flag.message.trim().toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(flag);
    }
  }

  return merged;
}

export function escapeXmlTag(content: string, tagName: string): string {
  const closePattern = new RegExp(`</${tagName}>`, 'gi');
  return content.replace(closePattern, `<\\/${tagName}>`);
}
