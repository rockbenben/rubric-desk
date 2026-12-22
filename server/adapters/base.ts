import type { ContentBlock, ModelId, QuestionType } from '../../shared/types.js';

export type CompiledQuestion =
  | {
      type: 'noul';
      instructions: string;
      criteria?: {
        true_description?: string;
        false_description?: string;
      };
    }
  | {
      type: 'choice';
      instructions: string;
      criteria: Record<string, string>;
    }
  | {
      type: 'score';
      instructions: string;
      criteria: string[];
    };

export interface RawDecisionAnswer {
  type: QuestionType;
  noul?: number;
  choice?: string;
  score?: number;
  confidence: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
}

export interface AdapterCallResult {
  answers: Record<string, RawDecisionAnswer>;
  inputTokens: number;
  outputTokens: number;
  model: string;
}

export interface AdapterTestResult {
  ok: boolean;
  model: string;
  latencyMs: number;
  sampleNoul: number;
  sampleConfidence: number;
  inputTokens: number;
  note: string;
}

export interface DecisionModelAdapter {
  readonly id: string;
  evaluate(params: {
    model: ModelId;
    input: string | ContentBlock[];
    questions: Record<string, CompiledQuestion>;
    signal?: AbortSignal;
  }): Promise<AdapterCallResult>;
  testConnection(model: ModelId): Promise<AdapterTestResult>;
}
