import { describe, expect, it, vi, beforeEach } from 'vitest';
import { dispatchWhatsApp } from '../whatsappDispatch';
import * as whatsappTemplates from '../whatsappTemplates';
import { WhatsAppSendError } from '../providers/whatsapp';

// WhatsApp launch-completion pass (WORKLOG.md 2026-08-27): flipping application_invitation/
// application_documents_requested/application_approved/application_declined/lease_ready to
// approved:true makes dispatchWhatsApp() reach the real provider call for the first time -- before
// this pass, neither the provider call nor the whatsapp_messages insert was wrapped in a try/catch,
// so a network failure calling Meta (or a genuine DB insert error) would throw all the way up
// through every call site (decide/route.ts, send/route.ts, ...), turning a successfully-completed
// core action (an application already approved, a lease already sent) into a misleading 500 to the
// caller. These are pure unit tests (mocked provider + a minimal fake Supabase client) proving the
// fix: dispatchWhatsApp() now fails soft, returning `{ sent: false, reason: 'send_failed' }`,
// exactly the "A WhatsApp failure must NOT roll back a successfully completed core business
// action" + "safe provider error handling" requirements for this pass.
//
// lease_ready is used as the template under test specifically because it has no entry in
// whatsappDispatch.ts's internal TEMPLATE_CATEGORY map -- so the org/user notification_preferences
// lookups are skipped entirely, keeping the fake client's required surface minimal (just the
// existing-message idempotency check, then the insert).

const mockSendTemplateMessage = vi.fn();
vi.mock('../providers/whatsapp', async () => ({
  // The real module's exports (WhatsAppSendError is used to classify failures), with the provider replaced.
  ...(await vi.importActual<Record<string, unknown>>('../providers/whatsapp')),
  getWhatsAppProvider: () => ({ sendTemplateMessage: mockSendTemplateMessage }),
  isWhatsAppProviderConfigured: () => true,
}));

// Audit 2026-11-21 (WA-03/WA-04): the dispatcher now (1) checks idempotency with
// .neq('status','failed').limit(1) instead of .maybeSingle(), (2) inserts the 'queued' row BEFORE
// calling the provider, (3) attaches the provider id with an update, and (4) marks the row 'failed'
// when the provider call fails. The fake records every update so the tests can assert on them.
function buildFakeServiceClient(opts: {
  existingMessage?: { id: string } | null;
  insertError?: { message: string; code?: string } | null;
  insertedId?: string;
}) {
  const updates: Record<string, unknown>[] = [];
  // Outbox (migration 221): every send attempt is settled through whatsapp_record_send_result. The
  // fake answers like the real function: ok -> 'sent'; permanent failure -> dead letter ('failed');
  // transient failure -> still 'queued' with a retry scheduled.
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const client = {
    updates,
    rpcCalls,
    rpc: (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      const status = args.p_ok ? 'sent' : args.p_permanent ? 'failed' : 'queued';
      return Promise.resolve({ data: { status }, error: null });
    },
    from: (table: string) => {
      if (table === 'whatsapp_messages') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  neq: () => ({
                    limit: () =>
                      Promise.resolve({
                        data: opts.existingMessage ? [opts.existingMessage] : [],
                        error: null,
                      }),
                  }),
                }),
              }),
            }),
          }),
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve(
                  opts.insertError
                    ? { data: null, error: opts.insertError }
                    : { data: { id: opts.insertedId ?? 'msg-1' }, error: null },
                ),
            }),
          }),
          update: (values: Record<string, unknown>) => ({
            eq: () => {
              updates.push(values);
              return Promise.resolve({ error: null });
            },
          }),
        };
      }
      // writeAuditEvent's own insert (only reached on the success path -- actorUserId is null in
      // every test here, so resolveActorSnapshot short-circuits and never queries a table itself).
      if (table === 'audit_events') {
        return { insert: () => Promise.resolve({ error: null }) };
      }
      // STOP list (migration 219): no number in these tests has opted out.
      if (table === 'whatsapp_channel_blocks') {
        return {
          select: () => ({
            eq: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }),
          }),
        };
      }
      throw new Error(`buildFakeServiceClient: unexpected table "${table}"`);
    },
  };
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('dispatchWhatsApp -- failure resilience (WORKLOG.md 2026-08-27)', () => {
  it('never throws when the real provider call fails (e.g. network error calling Meta) -- returns sent:false, queued for retry (outbox, migration 221)', async () => {
    mockSendTemplateMessage.mockRejectedValue(new Error('ECONNREFUSED talking to Meta'));
    const client = buildFakeServiceClient({ existingMessage: null });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {
          organizationName: 'Acme',
          propertyLabel: 'Property A',
          leaseUrl: 'https://x/my-lease',
        },
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result.sent).toBe(false);
    // 2026-11-22: a network error is transient, so the message stays queued and the outbox retries it
    // (before the outbox existed this was a final 'send_failed').
    expect(result.reason).toBe('queued_for_retry');
  });

  it('never throws when the whatsapp_messages record cannot be written -- returns sent:false, reason:send_failed, and never calls the provider (record-before-send, WA-03)', async () => {
    mockSendTemplateMessage.mockResolvedValue({ providerMessageId: 'wamid-1' });
    const client = buildFakeServiceClient({
      existingMessage: null,
      insertError: { message: 'relation "whatsapp_messages" constraint violation' },
    });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {
          organizationName: 'Acme',
          propertyLabel: 'Property A',
          leaseUrl: 'https://x/my-lease',
        },
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result.sent).toBe(false);
    expect(result.reason).toBe('send_failed');
    // Before 2026-11-21 the provider was called FIRST, so this case meant a message had already
    // gone out with no record of it -- and the next trigger sent it again.
    expect(mockSendTemplateMessage).not.toHaveBeenCalled();
  });

  it('settles a transient provider failure as a retry and never stores the raw error (WA-03 + outbox)', async () => {
    mockSendTemplateMessage.mockRejectedValue(new Error('ECONNRESET'));
    const client = buildFakeServiceClient({ existingMessage: null, insertedId: 'msg-7' });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result).toMatchObject({ reason: 'queued_for_retry', whatsappMessageId: 'msg-7' });
    expect(client.rpcCalls).toEqual([
      {
        fn: 'whatsapp_record_send_result',
        args: expect.objectContaining({ p_message_id: 'msg-7', p_ok: false, p_permanent: false }),
      },
    ]);
    expect(JSON.stringify(client.rpcCalls)).not.toContain('ECONNRESET');
    expect(client.updates).toHaveLength(0);
  });

  it('dead-letters a permanent provider rejection at once (no retries of a request that cannot succeed)', async () => {
    mockSendTemplateMessage.mockRejectedValue(
      new WhatsAppSendError(
        'Meta WhatsApp send failed (400): template not found',
        true,
        400,
        '132001',
      ),
    );
    const client = buildFakeServiceClient({ existingMessage: null, insertedId: 'msg-9' });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result.reason).toBe('send_failed');
    expect(client.rpcCalls[0]?.args).toMatchObject({
      p_ok: false,
      p_permanent: true,
      p_error: 'permanent http_400 code_132001',
    });
    expect(JSON.stringify(client.rpcCalls)).not.toContain('template not found');
  });

  it('attaches the provider message id to the reserved row after a successful send', async () => {
    mockSendTemplateMessage.mockResolvedValue({ providerMessageId: 'wamid-attach' });
    const client = buildFakeServiceClient({ existingMessage: null, insertedId: 'msg-8' });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result).toMatchObject({ sent: true, whatsappMessageId: 'msg-8' });
    // Recorded through whatsapp_record_send_result (status 'sent', payload cleared) since 2026-11-22.
    expect(client.rpcCalls[0]).toMatchObject({
      fn: 'whatsapp_record_send_result',
      args: { p_message_id: 'msg-8', p_ok: true, p_provider_message_id: 'wamid-attach' },
    });
    expect(client.updates).toEqual([]);
  });

  it('a unique-index refusal of the reservation (concurrent duplicate) is already_sent, never a second send', async () => {
    const client = buildFakeServiceClient({
      existingMessage: null,
      insertError: { message: 'duplicate key value', code: '23505' },
    });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result).toMatchObject({ sent: false, reason: 'already_sent' });
    expect(mockSendTemplateMessage).not.toHaveBeenCalled();
  });

  it('an existing non-failed message short-circuits as already_sent', async () => {
    const client = buildFakeServiceClient({ existingMessage: { id: 'msg-old' } });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result).toMatchObject({
      sent: false,
      reason: 'already_sent',
      whatsappMessageId: 'msg-old',
    });
    expect(mockSendTemplateMessage).not.toHaveBeenCalled();
  });

  it('never surfaces the raw provider error message in the returned result (logged server-side only)', async () => {
    mockSendTemplateMessage.mockRejectedValue(
      new Error('Meta API secret token abc123 rejected: invalid credentials'),
    );
    const client = buildFakeServiceClient({ existingMessage: null });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(JSON.stringify(result)).not.toContain('abc123');
    expect(JSON.stringify(result)).not.toContain('secret token');
  });

  it('still succeeds normally when the provider send works (control case, proves the try/catch did not break the happy path)', async () => {
    mockSendTemplateMessage.mockResolvedValue({ providerMessageId: 'wamid-2' });
    const client = buildFakeServiceClient({ existingMessage: null, insertedId: 'msg-42' });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result.sent).toBe(true);
    expect(result.whatsappMessageId).toBe('msg-42');
  });

  // All 13 registered templates are approved as of this same pass (whatsappTemplates.ts,
  // 2026-08-27 reconciliation) -- there is currently no real registered template name left to
  // exercise the "unapproved template blocked before any provider call" safety gate against
  // end-to-end (applicationAndLeaseWhatsApp.test.ts's old "template-approval gate" describe block
  // relied on these same 5 templates being unapproved, and is updated this same pass to match the
  // new, true state). The gate itself (dispatchWhatsApp checks isWhatsAppTemplateApproved() before
  // ever calling getWhatsAppProvider()) is still real, still load-bearing production logic for
  // whichever template Meta hasn't approved next -- proven here at the unit level via a scoped
  // spy on the registry check (not a file-wide mock, which would also defang the "control case"
  // success test above), so this safety property keeps direct test coverage.
  it('the approval gate blocks a real send and never calls the provider when isWhatsAppTemplateApproved() is false', async () => {
    const approvalSpy = vi
      .spyOn(whatsappTemplates, 'isWhatsAppTemplateApproved')
      .mockReturnValue(false);
    const client = buildFakeServiceClient({ existingMessage: null });

    const result = await dispatchWhatsApp(
      client as unknown as Parameters<typeof dispatchWhatsApp>[0],
      {
        orgId: 'org-1',
        toPhone: '+27821234567',
        templateName: 'lease_ready',
        variables: {},
        relatedEntityType: 'leases',
        relatedEntityId: 'lease-1',
        actorUserId: null,
      },
    );

    expect(result.sent).toBe(false);
    expect(result.reason).toBe('template_not_approved');
    expect(mockSendTemplateMessage).not.toHaveBeenCalled();

    approvalSpy.mockRestore();
  });
});
