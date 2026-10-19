import type { OutputKind } from './review-schema.js';
import type { SupervisorMode } from './policy.js';

/** Everything the adapter needs to make exactly one model request. */
export type SupervisorCall = {
  kind: OutputKind;
  mode: SupervisorMode | 'fake';
  model: string;
  system: string;
  user: string;
  schemaName: string;
  schema: Record<string, unknown>;
  maxOutputTokens: number;
  /** Required for real providers: an open BudgetGuard reservation for this exact model. */
  reservationId?: string;
  signal?: AbortSignal;
};

/** Provider-neutral raw result; parsing/validation happens in ReviewService for every provider alike. */
export type RawSupervisorResponse = {
  status: 'completed' | 'incomplete' | 'refused';
  outputText?: string;
  refusal?: string;
  incompleteReason?: string;
  usage?: { inputTokens: number; outputTokens: number };
  providerRequestId?: string;
  model?: string;
};

/** Thrown for transport/HTTP failures. `sent` tells whether the request may have reached the provider. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly sent: boolean,
    readonly httpStatus?: number,
    readonly providerRequestId?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface SupervisorAdapter {
  readonly provider: 'fake' | 'openai';
  review(call: Omit<SupervisorCall, 'kind'>): Promise<RawSupervisorResponse>;
  answer(call: Omit<SupervisorCall, 'kind'>): Promise<RawSupervisorResponse>;
  propose(call: Omit<SupervisorCall, 'kind'>): Promise<RawSupervisorResponse>;
}

export function dispatch(adapter: SupervisorAdapter, call: SupervisorCall): Promise<RawSupervisorResponse> {
  const { kind, ...rest } = call;
  if (kind === 'REVIEW') return adapter.review(rest);
  if (kind === 'ASK') return adapter.answer(rest);
  return adapter.propose(rest);
}
