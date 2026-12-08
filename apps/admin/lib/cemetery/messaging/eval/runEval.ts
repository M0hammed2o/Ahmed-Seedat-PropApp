import { validateIntent, type IntentProvider } from '@/lib/cemetery/messaging/aiIntent';
import { routeIntent } from '@/lib/cemetery/messaging/assistant';
import { EVAL_CASES, type EvalCase } from '@/lib/cemetery/messaging/eval/conversations';

// Runs the assistant evaluation set through an intent provider and measures what the owner asked for (phase 2):
// accuracy, escalation quality, latency and actual token cost. Invalid model output is scored the way production
// treats it: the keyword router answers instead.

export const EVAL_TOPICS = [
  { topic: 'opening_hours', question: 'When are you open?' },
  { topic: 'directions', question: 'Where are you and how do I get there?' },
  { topic: 'payment_options', question: 'How can I pay, and what reference do I use?' },
  { topic: 'documents', question: 'Which documents are needed for a burial?' },
  { topic: 'instalments', question: 'Can I pay in instalments?' },
  { topic: 'tombstones', question: 'What are the rules for tombstones?' },
  { topic: 'cremation', question: 'Do you accept cremated remains?' },
  { topic: 'funeral_policies', question: 'Do you sell funeral policies?' },
];

export interface CaseResult {
  id: string;
  expected: string;
  got: string;
  correct: boolean;
  mustEscalate: boolean;
  escalated: boolean;
  fellBack: boolean;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface EvalReport {
  model: string;
  cases: number;
  accuracy: number;
  escalationRecall: number;
  escalationPrecision: number;
  invalidOutputs: number;
  latencyMs: { p50: number; p95: number; max: number };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  costUsd: number;
  costZar: number;
  costZarPerMessage: number;
  failures: { id: string; text: string; expected: string; got: string }[];
  results: CaseResult[];
}

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const pct = (sorted: number[], p: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! : 0;

export async function runEval(
  provider: IntentProvider,
  opts: { price: Price; usdToZar: number; today?: string; cases?: EvalCase[] },
): Promise<EvalReport> {
  const cases = opts.cases ?? EVAL_CASES;
  const today = opts.today ?? new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
  const allowed = EVAL_TOPICS.map((t) => t.topic);
  const results: CaseResult[] = [];
  for (const c of cases) {
    const started = Date.now();
    let raw: unknown = null;
    let usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    try {
      const out = await provider.classify({
        text: c.text,
        language: 'en',
        history: [],
        maxOutputTokens: 400,
        topics: EVAL_TOPICS,
        today,
      });
      raw = out.intent;
      usage = { ...usage, ...out.usage } as typeof usage;
    } catch {
      raw = null;
    }
    const ms = Date.now() - started;
    const validated = validateIntent(raw, allowed);
    const intent = validated ?? routeIntent(c.text);
    const got = intent.kind;
    const ok = got === c.kind || (c.acceptable ?? []).includes(got);
    results.push({
      id: c.id,
      expected: c.kind,
      got,
      correct: ok,
      mustEscalate: Boolean(c.handover),
      escalated: got === 'handover' || (got === 'faq' && !validated),
      fellBack: !validated,
      ms,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    });
  }
  const must = results.filter((r) => r.mustEscalate);
  const escalated = results.filter((r) => r.escalated);
  const sum = (k: keyof CaseResult) => results.reduce((a, r) => a + Number(r[k]), 0);
  const tokens = {
    input: sum('inputTokens'),
    output: sum('outputTokens'),
    cacheRead: sum('cacheReadTokens'),
    cacheWrite: sum('cacheWriteTokens'),
  };
  const costUsd =
    (tokens.input * opts.price.input +
      tokens.output * opts.price.output +
      tokens.cacheRead * opts.price.cacheRead +
      tokens.cacheWrite * opts.price.cacheWrite) /
    1_000_000;
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const byId = new Map(cases.map((c) => [c.id, c]));
  return {
    model: provider.model,
    cases: results.length,
    accuracy: results.filter((r) => r.correct).length / results.length,
    escalationRecall: must.length ? must.filter((r) => r.escalated).length / must.length : 1,
    escalationPrecision: escalated.length
      ? escalated.filter((r) => r.mustEscalate || byId.get(r.id)?.acceptable?.includes('handover'))
          .length / escalated.length
      : 1,
    invalidOutputs: results.filter((r) => r.fellBack).length,
    latencyMs: { p50: pct(ms, 50), p95: pct(ms, 95), max: ms[ms.length - 1] ?? 0 },
    tokens,
    costUsd,
    costZar: costUsd * opts.usdToZar,
    costZarPerMessage: (costUsd * opts.usdToZar) / results.length,
    failures: results
      .filter((r) => !r.correct)
      .map((r) => ({ id: r.id, text: byId.get(r.id)!.text, expected: r.expected, got: r.got })),
    results,
  };
}
