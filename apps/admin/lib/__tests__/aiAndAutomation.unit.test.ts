import { describe, expect, it, vi } from 'vitest';
import {
  loadIntentClassifier,
  registerIntentClassifier,
  registeredIntentClassifiers,
  selectIntentClassifier,
} from '../ai/intentClassifier';
import { parseTenantUpdate, routeCopilotIntent } from '../managerCopilot';
import { decisionMessage } from '../tenantConversations';

// Vendor-neutral classifier registry, copilot routing for the new administrative intents, and the
// fixed wording of approval notices (2026-11-22). Pure: no database, no network.

describe('intent classifier registry', () => {
  it('selects a vendor only when its credential is present, and never errors', () => {
    expect(selectIntentClassifier('anthropic', { ANTHROPIC_API_KEY: 'x' })).toBe('anthropic');
    expect(selectIntentClassifier('anthropic', {})).toBeNull();
    expect(selectIntentClassifier('mock', {})).toBe('mock');
    expect(selectIntentClassifier('some-unknown-vendor', { ANTHROPIC_API_KEY: 'x' })).toBeNull();
    expect(selectIntentClassifier(undefined, {})).toBeNull();
  });

  it('accepts another vendor without code changes in the features', async () => {
    const classify = vi.fn().mockResolvedValue({
      intent: { kind: 'balance' },
      refused: false,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    registerIntentClassifier('vendor-x', {
      credentialEnv: 'VENDOR_X_KEY',
      load: async () => classify,
    });
    expect(registeredIntentClassifiers()).toContain('vendor-x');
    expect(selectIntentClassifier('vendor-x', { VENDOR_X_KEY: 'k' })).toBe('vendor-x');
    const fn = await loadIntentClassifier('vendor-x');
    await fn({ model: 'm', system: 's', schema: {}, content: 'c', maxOutputTokens: 10 });
    expect(classify).toHaveBeenCalledOnce();
  });

  it('refuses reserved or malformed vendor ids', () => {
    expect(() =>
      registerIntentClassifier('mock', { credentialEnv: 'X', load: async () => vi.fn() }),
    ).toThrow();
    expect(() =>
      registerIntentClassifier('Bad Id', { credentialEnv: 'X', load: async () => vi.fn() }),
    ).toThrow();
  });
});

describe('copilot administrative intents', () => {
  it('routes the new questions', () => {
    expect(routeCopilotIntent('which reminders were delivered this month?')).toBe(
      'reminder_status',
    );
    expect(routeCopilotIntent('any inspection requests?')).toBe('inspections');
    expect(routeCopilotIntent('give me a portfolio summary')).toBe('portfolio_summary');
    expect(routeCopilotIntent('summarise properties with issues')).toBe('property_summary');
    expect(routeCopilotIntent('tell tenants at Sea View: water off Friday 9-12')).toBe(
      'tenant_update',
    );
    // Existing behaviour unchanged.
    expect(routeCopilotIntent('send overdue reminders')).toBe('send_overdue_reminders');
    expect(routeCopilotIntent("who hasn't paid this month")).toBe('unpaid_this_month');
  });

  it('parses a tenant update only when both property and message are clear', () => {
    expect(parseTenantUpdate('tell tenants at Sea View: the water will be off on Friday')).toEqual({
      property: 'Sea View',
      message: 'the water will be off on Friday',
    });
    expect(
      parseTenantUpdate('notify all tenants in 12 Main Road - lift repairs on Monday'),
    ).toEqual({
      property: '12 Main Road',
      message: 'lift repairs on Monday',
    });
    expect(parseTenantUpdate('tell tenants something')).toBeNull();
    expect(parseTenantUpdate('tell tenants at X: hi')).toBeNull();
  });
});

describe('approval notices to tenants', () => {
  it('uses fixed wording per outcome and never echoes staff or model text', () => {
    expect(decisionMessage('create_maintenance_ticket', 'executed', { ticketId: 't1' })).toMatch(
      /approved and logged/,
    );
    expect(decisionMessage('inspection_request', 'executed', { acknowledged: true })).toMatch(
      /contact you to agree/,
    );
    expect(
      decisionMessage('inspection_request', 'executed', {
        scheduledAt: '2026-12-01T08:00:00.000Z',
      }),
    ).toMatch(/scheduled for .*December 2026/);
    expect(decisionMessage('create_maintenance_ticket', 'rejected', {})).toMatch(/reviewed/);
    expect(decisionMessage('send_overdue_reminders', 'executed', { sent: 3 })).toBeNull();
  });
});
