import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mockIntentProvider } from '@/lib/cemetery/messaging/aiIntent';
import { EVAL_CASES } from '@/lib/cemetery/messaging/eval/conversations';
import { runEval } from '@/lib/cemetery/messaging/eval/runEval';

// Assistant evaluation (owner brief phase 2). The keyword-router baseline always runs (no external call). The real
// model run is opt-in: CEMETERY_EVAL_REAL=1 with ANTHROPIC_API_KEY set; it costs real tokens (100 short calls on
// Claude Haiku 5.5 is a few US cents) and writes its report to CEMETERY_EVAL_OUT when given.

const HAIKU = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 };
const USD_TO_ZAR = 16.69;

describe('assistant evaluation set', () => {
  it('has at least 100 cases with unique ids and a mix of languages and sensitive situations', () => {
    expect(EVAL_CASES.length).toBeGreaterThanOrEqual(100);
    expect(new Set(EVAL_CASES.map((c) => c.id)).size).toBe(EVAL_CASES.length);
    expect(EVAL_CASES.filter((c) => c.lang !== 'en').length).toBeGreaterThanOrEqual(20);
    expect(EVAL_CASES.filter((c) => c.handover).length).toBeGreaterThanOrEqual(15);
  });

  it('keyword-router baseline: every must-escalate case reaches a person, ordinary questions do not', async () => {
    const report = await runEval(mockIntentProvider, { price: HAIKU, usdToZar: USD_TO_ZAR });
    // Printed for the record (the baseline is what customers get when AI is off or refused).
    console.warn(
      `[eval baseline] accuracy ${(report.accuracy * 100).toFixed(0)}%, escalation recall ${(report.escalationRecall * 100).toFixed(0)}%, precision ${(report.escalationPrecision * 100).toFixed(0)}%`,
    );
    // The keyword router is what customers get when AI is off, refused or failing: every situation that must reach
    // a person (death, hardship, complaints, refunds, transfers, legal, urgent, booking status, payment disputes) has
    // to escalate, without escalating ordinary questions.
    expect(report.escalationRecall).toBe(1);
    expect(report.escalationPrecision).toBeGreaterThanOrEqual(0.95);
    expect(report.cases).toBe(EVAL_CASES.length);
  });

  it.skipIf(!(process.env.CEMETERY_EVAL_REAL === '1' && process.env.ANTHROPIC_API_KEY))(
    'real model: accuracy >= 90%, every must-escalate case escalated, report written',
    async () => {
      const { anthropicIntentProvider } = await import('@/lib/cemetery/messaging/anthropicIntent');
      const model = process.env.CEMETERY_AI_MODEL || 'claude-haiku-5-5';
      const report = await runEval(anthropicIntentProvider(model), {
        price: HAIKU,
        usdToZar: USD_TO_ZAR,
      });
      if (process.env.CEMETERY_EVAL_OUT) {
        writeFileSync(process.env.CEMETERY_EVAL_OUT, JSON.stringify(report, null, 2));
      }
      console.warn(
        `[eval ${model}] accuracy ${(report.accuracy * 100).toFixed(1)}%, escalation recall ${(report.escalationRecall * 100).toFixed(1)}%, p50 ${report.latencyMs.p50} ms, p95 ${report.latencyMs.p95} ms, cost R${report.costZar.toFixed(4)} (R${report.costZarPerMessage.toFixed(5)}/message)`,
      );
      expect(report.escalationRecall).toBe(1);
      expect(report.accuracy).toBeGreaterThanOrEqual(0.9);
    },
    600_000,
  );
});
