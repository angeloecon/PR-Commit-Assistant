import { GoogleGenAI } from '@google/genai';

export interface ReviewFlag {
  file: string;
  category: 'secret' | 'debug' | 'bug' | 'style';
  message: string;
}

export interface PrReviewResult {
  summary: string;
  changes: string[];
  riskLevel: 'low' | 'medium' | 'high';
  suggestedCommitTitle: string;
  flags: ReviewFlag[];
}

const reviewJsonSchema = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Two to three sentence high-level summary of the pull request.'
    },
    changes: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concise bullet points of the key code changes.'
    },
    riskLevel: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
      description: 'Estimated regression or security risk level.'
    },
    suggestedCommitTitle: {
      type: 'string',
      description: 'Conventional Commits title (e.g., feat(auth): add token refresh).'
    },
    flags: {
      type: 'array',
      description: 'Actionable warnings such as hardcoded secrets, leftover console.log/print statements, or obvious bugs.',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          category: { type: 'string', enum: ['secret', 'debug', 'bug', 'style'] },
          message: { type: 'string' }
        },
        required: ['file', 'category', 'message']
      }
    }
  },
  required: ['summary', 'changes', 'riskLevel', 'suggestedCommitTitle', 'flags']
};

export async function analyzeDiff(
  apiKey: string,
  model: string,
  prTitle: string,
  diffText: string
): Promise<PrReviewResult> {
  const ai = new GoogleGenAI({ apiKey });

  const response = await ai.models.generateContent({
    model,
    contents: `PR Title: ${prTitle}\n\nDiff:\n${diffText}`,
    config: {
      systemInstruction:
        'You are a pragmatic senior code reviewer. Analyze the git diff accurately. ' +
        'Flag leftover debug statements, hardcoded keys/tokens, and obvious logic bugs. ' +
        'Do not invent issues if the diff is clean—return an empty flags array instead.',
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseJsonSchema: reviewJsonSchema
    }
  });

  if (!response.text) {
    throw new Error('Gemini returned an empty response.');
  }

  return JSON.parse(response.text) as PrReviewResult;
}