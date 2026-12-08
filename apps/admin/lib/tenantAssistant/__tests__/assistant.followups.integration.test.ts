import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Assistant follow-ups, media storage, language, multi-tenancy selection, consent and approval
// notices (2026-11-22), end to end against the local Supabase test stack with the MOCK WhatsApp
// provider (nothing leaves the machine). The malware scan is replaced by a stub that reports clean,
// because no scanner is configured in tests (production refuses to store without one).

for (const k of [
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_WEBHOOK_SECRET',
  'WHATSAPP_UAT_OVERRIDE_NUMBER',
  'TENANT_AI_PROVIDER',
  'ANTHROPIC_API_KEY',
]) {
  delete process.env[k];
}

vi.mock('@/lib/uploadScan', () => ({
  scanUpload: async (bytes: Uint8Array) => ({
    clean: true,
    verdict: {
      bytes,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      scanner: 'test-stub',
    },
  }),
}));

const SUPABASE_URL = 'http://127.0.0.1:54321';
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_KEY;

const { processWhatsAppWebhookEvent, dispatchWhatsApp } = await import('@/lib/whatsappDispatch');
const { notifyTenantOfDecision } = await import('@/lib/tenantConversations');

let reachable = false;
try {
  reachable = (await fetch(`${SUPABASE_URL}/auth/v1/health`)).ok;
} catch {
  reachable = false;
}
const describeIfSupabase = reachable ? describe : describe.skip;

function phone(): string {
  return `+2783${String(crypto.randomInt(0, 9_999_999)).padStart(7, '0')}`;
}

describeIfSupabase(
  'tenant assistant follow-ups and context (real local Supabase, mock WhatsApp)',
  () => {
    const svc: SupabaseClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const stamp = crypto.randomUUID().slice(0, 8);
    const phoneA = phone();
    const phoneShared = phone();
    const orgs: string[] = [];
    const tenants: Record<string, { orgId: string; tenantId: string }> = {};

    async function seed(name: string, tenantName: string, tenantPhone: string, amount: number) {
      const { data: org, error } = await svc
        .from('organizations')
        .insert({ legal_name: name, org_type: 'agency', status: 'active' })
        .select('id')
        .single();
      if (error) throw error;
      orgs.push(org.id);
      const { data: property } = await svc
        .from('properties')
        .insert({
          org_id: org.id,
          nickname: `${name} House`,
          address_line1: '1 Test St',
          city: 'Durban',
          country: 'ZA',
          property_type: 'house',
        })
        .select('id')
        .single();
      const { data: unit } = await svc
        .from('units')
        .insert({
          property_id: property!.id,
          org_id: org.id,
          unit_label: 'Unit 1',
          status: 'occupied',
        })
        .select('id')
        .single();
      const { data: tenant } = await svc
        .from('tenants')
        .insert({ org_id: org.id, full_name: tenantName, status: 'active', phone: tenantPhone })
        .select('id')
        .single();
      const { data: lease } = await svc
        .from('leases')
        .insert({
          org_id: org.id,
          unit_id: unit!.id,
          start_date: '2026-01-01',
          end_date: '2026-12-31',
          rent_amount: amount,
          status: 'active',
          source: 'manual',
        })
        .select('id')
        .single();
      await svc
        .from('lease_tenants')
        .insert({ lease_id: lease!.id, tenant_id: tenant!.id, is_primary: true });
      await svc.from('verified_phone_numbers').insert({
        org_id: org.id,
        entity_type: 'tenant',
        entity_id: tenant!.id,
        phone_number_e164: tenantPhone,
      });
      const inv = await svc.from('invoices').insert({
        org_id: org.id,
        lease_id: lease!.id,
        tenant_id: tenant!.id,
        period: '2026-11-01',
        amount,
        status: 'issued',
        issued_at: new Date().toISOString(),
        source: 'rent_schedule',
      });
      if (inv.error) throw inv.error;
      await svc
        .from('tenant_messaging_settings')
        .insert({ org_id: org.id, assistant_mode: 'rules' });
      return { orgId: org.id as string, tenantId: tenant!.id as string };
    }

    async function inbound(from: string, payload: Record<string, unknown>) {
      const id = `wamid.${crypto.randomUUID()}`;
      await processWhatsAppWebhookEvent(svc, {
        rawBody: JSON.stringify({ from, providerMessageId: id, ...payload }),
        signatureHeader: 'mock',
      });
      return id;
    }

    async function replies(orgId: string) {
      const { data } = await svc
        .from('tenant_conversation_messages')
        .select('body, intent, status')
        .eq('org_id', orgId)
        .eq('direction', 'outbound')
        .order('created_at', { ascending: true });
      return (data ?? []) as { body: string; intent: string | null; status: string }[];
    }
    const last = async (orgId: string) => (await replies(orgId)).at(-1);

    beforeAll(async () => {
      tenants.a = await seed(`Followup Org A ${stamp}`, 'Ayanda Zulu', phoneA, 5200);
      tenants.s1 = await seed(`Followup Org S1 ${stamp}`, 'Lindiwe Dube', phoneShared, 3100);
      tenants.s2 = await seed(`Followup Org S2 ${stamp}`, 'Lindiwe Dube', phoneShared, 4400);
    }, 60000);

    afterAll(async () => {
      await svc.from('whatsapp_sender_contexts').delete().eq('phone_e164', phoneShared);
      await svc.from('whatsapp_channel_blocks').delete().in('phone_e164', [phoneA, phoneShared]);
      for (const orgId of orgs) {
        const { data: docs } = await svc
          .from('documents')
          .select('storage_path')
          .eq('org_id', orgId);
        const paths = ((docs ?? []) as { storage_path: string }[]).map((d) => d.storage_path);
        if (paths.length) await svc.storage.from('documents').remove(paths);
        await svc.from('documents').delete().eq('org_id', orgId);
        await svc.from('assistant_actions').delete().eq('org_id', orgId);
        await svc.from('tenant_conversation_messages').delete().eq('org_id', orgId);
        await svc.from('tenant_conversations').delete().eq('org_id', orgId);
        await svc.from('tenant_messaging_settings').delete().eq('org_id', orgId);
        await svc.from('tenant_communication_preferences').delete().eq('org_id', orgId);
        await svc.from('notifications').delete().eq('org_id', orgId);
        await svc.from('maintenance_tickets').delete().eq('org_id', orgId);
        await svc.from('whatsapp_messages').delete().eq('org_id', orgId);
        await svc.from('whatsapp_webhook_events').delete().eq('org_id', orgId);
        await svc.from('invoices').delete().eq('org_id', orgId);
        await svc.from('verified_phone_numbers').delete().eq('org_id', orgId);
        await svc.from('leases').delete().eq('org_id', orgId);
        // tenant_consent_events is append-only, but deleting the tenant removes them by cascade.
        await svc.from('tenants').delete().eq('org_id', orgId);
        await svc.from('units').delete().eq('org_id', orgId);
        await svc.from('properties').delete().eq('org_id', orgId);
        await svc.from('organizations').delete().eq('id', orgId);
      }
    }, 60000);

    it('a number from the menu is answered as that menu item', async () => {
      await inbound(phoneA, { body: 'hi' });
      expect((await last(tenants.a!.orgId))?.intent).toBe('menu');
      await inbound(phoneA, { body: '1' });
      const reply = await last(tenants.a!.orgId);
      expect(reply?.intent).toBe('balance');
      expect(reply?.body).toContain('R5 200.00');
    }, 30000);

    it('a vague repair report gets a question, and the answer becomes the ticket', async () => {
      await inbound(phoneA, { body: 'I need a repair' });
      expect((await last(tenants.a!.orgId))?.intent).toBe('ask_repair_details');
      await inbound(phoneA, { body: 'the kitchen tap is leaking' });
      expect((await last(tenants.a!.orgId))?.intent).toBe('maintenance_report');
      const { data: tickets } = await svc
        .from('maintenance_tickets')
        .select('id, summary')
        .eq('org_id', tenants.a!.orgId);
      expect(tickets).toHaveLength(1);
      expect(String(tickets![0]!.summary)).toMatch(/kitchen tap/i);
    }, 30000);

    it('a photo sent next is downloaded, scanned, stored and attached to that ticket', async () => {
      await inbound(phoneA, {
        body: '[image]',
        media: { id: 'meta-media-1', mimeType: 'image/png' },
      });
      const reply = await last(tenants.a!.orgId);
      expect(reply?.intent).toBe('maintenance_photo');
      expect(reply?.body).toMatch(/added your photo/);
      const { data: docs } = await svc
        .from('documents')
        .select('maintenance_ticket_id, mime_type, storage_path, tenant_id')
        .eq('org_id', tenants.a!.orgId);
      expect(docs).toHaveLength(1);
      expect(docs![0]).toMatchObject({ mime_type: 'image/png', tenant_id: tenants.a!.tenantId });
      expect(docs![0]!.maintenance_ticket_id).toBeTruthy();
      expect(String(docs![0]!.storage_path).startsWith(`${tenants.a!.orgId}/`)).toBe(true);
    }, 30000);

    it('"isiZulu" saves the preference and says replies stay in English until reviewed', async () => {
      await inbound(phoneA, { body: 'isiZulu' });
      const reply = await last(tenants.a!.orgId);
      expect(reply?.intent).toBe('language');
      expect(reply?.body).toMatch(/not available yet/);
      const { data: prefs } = await svc
        .from('tenant_communication_preferences')
        .select('preferred_language')
        .eq('tenant_id', tenants.a!.tenantId)
        .single();
      expect(prefs?.preferred_language).toBe('zu');
    }, 30000);

    it('a number verified for two tenancies must choose one, and the stored menu is redacted', async () => {
      await inbound(phoneShared, { body: 'how much do I owe?' });
      // No balance from either organisation was answered.
      expect(await replies(tenants.s1!.orgId)).toHaveLength(0);
      expect(await replies(tenants.s2!.orgId)).toHaveLength(0);
      const { data: menu } = await svc
        .from('whatsapp_messages')
        .select('body, org_id, related_entity_type')
        .eq('to_number', phoneShared)
        .eq('related_entity_type', 'whatsapp_sender_context');
      expect(menu).toHaveLength(1);
      expect(String(menu![0]!.body)).toMatch(/rental selection menu/);
      expect(String(menu![0]!.body)).not.toMatch(/Followup Org/);

      const { data: ctx } = await svc
        .from('whatsapp_sender_contexts')
        .select('pending_options')
        .eq('phone_e164', phoneShared)
        .single();
      const options = ctx!.pending_options as { orgId: string; tenantId: string }[];
      const second = options[1]!;
      await inbound(phoneShared, { body: '2' });
      await inbound(phoneShared, { body: 'how much do I owe?' });
      const other = second.orgId === tenants.s1!.orgId ? tenants.s2! : tenants.s1!;
      const chosenReplies = await replies(second.orgId);
      expect(chosenReplies.at(-1)?.intent).toBe('balance');
      expect(chosenReplies.at(-1)?.body).toContain(
        second.orgId === tenants.s1!.orgId ? 'R3 100.00' : 'R4 400.00',
      );
      expect(await replies(other.orgId)).toHaveLength(0);
    }, 40000);

    it('STOP blocks templates and writes a withdrawal to the consent log; START grants again', async () => {
      await inbound(phoneA, { body: 'STOP' });
      const { data: events } = await svc
        .from('tenant_consent_events')
        .select('event, source')
        .eq('tenant_id', tenants.a!.tenantId);
      expect(events).toContainEqual({ event: 'withdrawn', source: 'stop_keyword' });
      const blocked = await dispatchWhatsApp(svc, {
        orgId: tenants.a!.orgId,
        toPhone: phoneA,
        templateName: 'rent_overdue_notice',
        variables: { a: '1' },
        relatedEntityType: 'rent_schedule:overdue',
        relatedEntityId: crypto.randomUUID(),
        actorUserId: null,
        tenantId: tenants.a!.tenantId,
      });
      expect(blocked).toMatchObject({ sent: false, reason: 'opted_out' });
      await inbound(phoneA, { body: 'START' });
      const { data: prefs } = await svc
        .from('tenant_communication_preferences')
        .select('whatsapp_consent')
        .eq('tenant_id', tenants.a!.tenantId)
        .single();
      expect(prefs?.whatsapp_consent).toBe('granted');
    }, 30000);

    it('an org requiring recorded consent sends no template to a tenant without it', async () => {
      await svc
        .from('tenant_messaging_settings')
        .update({ require_recorded_consent: true })
        .eq('org_id', tenants.s1!.orgId);
      const out = await dispatchWhatsApp(svc, {
        orgId: tenants.s1!.orgId,
        toPhone: phoneShared,
        templateName: 'rent_overdue_notice',
        variables: { a: '1' },
        relatedEntityType: 'rent_schedule:overdue',
        relatedEntityId: crypto.randomUUID(),
        actorUserId: null,
        tenantId: tenants.s1!.tenantId,
      });
      expect(out).toMatchObject({ sent: false, reason: 'consent_required' });
    }, 30000);

    it('the tenant is told when their request is approved, inside the 24-hour window', async () => {
      const { data: conv } = await svc
        .from('tenant_conversations')
        .select('id')
        .eq('org_id', tenants.a!.orgId)
        .single();
      const outcome = await notifyTenantOfDecision(
        svc,
        {
          org_id: tenants.a!.orgId,
          tenant_id: tenants.a!.tenantId,
          conversation_id: conv!.id as string,
          kind: 'inspection_request',
        },
        'executed',
        { acknowledged: true },
      );
      expect(outcome).toBe('sent');
      const reply = await last(tenants.a!.orgId);
      expect(reply?.intent).toBe('action_executed');
      expect(reply?.body).toMatch(/inspection request has been approved/);
    }, 30000);
  },
);
