import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { handleInbound } from '@/lib/cemetery/messaging/service';
import type * as Providers from '@/lib/cemetery/messaging/providers';

// Capture what the SMS provider is asked to send (the one-time code goes straight to the provider, migration 213).
const sentSms = vi.hoisted(() => [] as { to: string; body: string }[]);
vi.mock('@/lib/cemetery/messaging/providers', async (importOriginal) => {
  const real = await importOriginal<typeof Providers>();
  return {
    ...real,
    senderFor: (channel: string, settings: Parameters<typeof real.senderFor>[1]) => {
      const sender = real.senderFor(channel, settings);
      return {
        name: sender.name,
        send: async (m: { to: string; body: string }) => {
          sentSms.push(m);
          return sender.send(m);
        },
      };
    },
  };
});

// Real integration test against the local Supabase instance (same pattern as the smart-utility integration tests):
// an inbound WhatsApp message goes through the metered "understand" step (mock model, migration 204 budget), the
// database tools (migration 206 verification) and lands as a queued reply in the outbox. Nothing is sent: the
// organisation's providers are 'mock'.

const SUPABASE_URL = 'http://127.0.0.1:54321';
// The local Supabase demo service-role key (public default for `supabase start`, not a secret).
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

let supabaseReachable = false;
try {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/health`);
  supabaseReachable = res.ok;
} catch {
  supabaseReachable = false;
}
const describeIfSupabase = supabaseReachable ? describe : describe.skip;

describeIfSupabase('cemetery assistant inbound flow (real local Supabase integration)', () => {
  const svc: SupabaseClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const phone = `+2782${String(Date.now()).slice(-7)}`;
  let orgId: string;
  let n = 0;

  async function say(body: string) {
    n += 1;
    const result = await handleInbound(svc, {
      orgId,
      channel: 'whatsapp',
      from: phone,
      body,
      providerMessageId: `it-${orgId}-${n}`,
    });
    const { data: reply } = await svc
      .from('cemetery_messages')
      .select('body, sender, status')
      .eq('org_id', orgId)
      .eq('direction', 'outbound')
      .eq('idempotency_key', `reply-whatsapp-it-${orgId}-${n}`)
      .single();
    return { result, reply: reply as { body: string; sender: string; status: string } };
  }

  beforeAll(async () => {
    vi.stubEnv('CEMETERY_AI_PROVIDER', 'mock');
    const { data: org, error } = await svc
      .from('organizations')
      .insert({
        legal_name: `Assistant IT ${randomUUID().slice(0, 8)}`,
        org_type: 'agency',
        status: 'active',
        cemetery_enabled: true,
      })
      .select('id')
      .single();
    if (error) throw error;
    orgId = org!.id;
    const { data: cem } = await svc
      .from('cemeteries')
      .insert({ org_id: orgId, name: 'IT Park', is_demo: true })
      .select('id')
      .single();
    const { data: sec } = await svc
      .from('cemetery_sections')
      .insert({
        org_id: orgId,
        cemetery_id: cem!.id,
        code: 'Q',
        name: 'Section Q',
        sites_per_row: 2,
      })
      .select('id')
      .single();
    await svc.rpc('cemetery_generate_sites', { p_section_id: sec!.id, p_count: 1 });
    const { data: site } = await svc
      .from('cemetery_sites')
      .select('id')
      .eq('section_id', sec!.id)
      .single();
    const { data: holder } = await svc
      .from('cemetery_purchasers')
      .insert({ org_id: orgId, full_name: 'IT Holder', phone_e164: phone })
      .select('id')
      .single();
    const sale = await svc.rpc('cemetery_record_sale', {
      p_site_id: site!.id,
      p_purchaser_id: holder!.id,
      p_price: 5000,
      p_sale_date: new Date(Date.now() - 100 * 86_400_000).toISOString().slice(0, 10),
      p_deposit: 0,
      p_method: 'eft',
      p_reference: null,
      p_notes: null,
    });
    if (sale.error) throw sale.error;
    const inv = await svc.rpc('cemetery_invoice_manual', {
      p_purchaser_id: holder!.id,
      p_lines: [{ description: 'Grave maintenance', amount: 450 }],
      p_reason: 'Integration test charge',
    });
    if (inv.error) throw inv.error;
    const settings = await svc.from('cemetery_messaging_settings').insert({
      org_id: orgId,
      assistant_enabled: true,
      assistant_mode: 'ai',
      assistant_model: 'mock',
    });
    if (settings.error) throw settings.error;
    const budget = await svc.from('ai_org_budgets').insert({
      org_id: orgId,
      enabled: true,
      monthly_allowance_zar: 100,
      requests_per_minute: 60,
      requests_per_day: 1000,
      max_output_tokens: 400,
    });
    if (budget.error) throw budget.error;
  });

  // Message history and the usage ledger are append-only by design, so the test org cannot be deleted. Leave nothing
  // live: switch the assistant and the AI budget off and take this test's replies out of the outbox, so a shared
  // local database (and suites that count due messages) are unaffected by repeated runs.
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!orgId) return;
    await svc
      .from('cemetery_messaging_settings')
      .update({ assistant_enabled: false })
      .eq('org_id', orgId);
    await svc.from('ai_org_budgets').update({ enabled: false }).eq('org_id', orgId);
    await svc
      .from('cemetery_messages')
      .update({ status: 'blocked', block_reason: 'Integration test finished.' })
      .eq('org_id', orgId)
      .eq('status', 'queued');
  });

  // Eight full inbound round trips (record, meter, tools, outbox) in one test: on the local Docker stack each takes
  // 0.3-1 s, so the budget is 60 s rather than vitest's 5 s default.
  it(
    'withholds the balance until the customer verifies with a grave they hold, then answers from the ledger',
    { timeout: 60_000 },
    async () => {
      const first = await say('BALANCE');
      expect(first.result).toMatchObject({ replied: true, intent: 'balance', understoodVia: 'ai' });
      expect(first.reply.body).toMatch(/send VERIFY followed by a grave reference/i);
      expect(first.reply.body).not.toMatch(/R\d/);
      expect(first.reply).toMatchObject({ sender: 'assistant', status: 'queued' });

      expect((await say('VERIFY Q-999')).reply.body).toMatch(/could not verify you/);
      expect((await say('verify q-001')).reply.body).toMatch(/sent a 6-digit code by SMS/);
      const sms = sentSms.at(-1)!;
      expect(sms.to).toBe(phone);
      const code = sms.body.match(/\b(\d{6})\b/)![1]!;
      expect((await say(code === '000000' ? '111111' : '000000')).reply.body).toMatch(
        /not correct/,
      );
      expect((await say(code)).reply.body).toMatch(/verified for the next 30 minutes/);
      // The code was never written to message history.
      const { data: leaked } = await svc
        .from('cemetery_messages')
        .select('id')
        .eq('org_id', orgId)
        .like('body', `%${code}%`)
        .neq('direction', 'inbound');
      expect(leaked ?? []).toHaveLength(0);

      const after = await say('BALANCE');
      expect(after.reply.body).toMatch(/^Amount outstanding: R\d/);
      expect(after.reply.body).toContain('(1 open invoice(s))');
    },
  );

  it('records every model call in the usage ledger at the model price', async () => {
    const { data } = await svc
      .from('ai_usage_ledger')
      .select('feature, model, status, input_tokens, cost_zar')
      .eq('org_id', orgId);
    const rows = (data ?? []) as {
      feature: string;
      model: string;
      status: string;
      input_tokens: number;
      cost_zar: number;
    }[];
    // Every message except the two one-time codes went through the model (codes never reach an AI provider).
    expect(rows.length).toBe(n - 2);
    expect(rows.every((r) => r.feature === 'cemetery_assistant' && r.model === 'mock')).toBe(true);
    expect(
      rows.every((r) => r.status === 'ok' && r.input_tokens > 0 && Number(r.cost_zar) === 0),
    ).toBe(true);
  });

  it('keeps answering with the keyword router when the AI budget is switched off', async () => {
    await svc.from('ai_org_budgets').update({ enabled: false }).eq('org_id', orgId);
    const r = await say('MAINTENANCE');
    expect(r.result).toMatchObject({
      understoodVia: 'rules',
      fallback: 'disabled',
      intent: 'maintenance',
    });
    expect(r.reply.body).toContain('Maintenance pays for');
    const { data } = await svc
      .from('ai_usage_ledger')
      .select('status')
      .eq('org_id', orgId)
      .eq('status', 'blocked');
    expect((data ?? []).length).toBe(1);
  });
});
