import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import {
  ConversationControls,
  MessagingSettingsForm,
  ReplyForm,
  TemplateEditor,
} from '@/components/cemetery/messaging/MessagingForms';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { getCemeteryContext } from '@/lib/cemetery/access';
import { UUID } from '@/lib/cemetery/http';
import { FaqEditor, type FaqRow } from '@/components/cemetery/messaging/FaqEditor';

const HANDOVER_LABEL: Record<string, string> = {
  requested: 'asked for a person',
  bereavement: 'bereavement',
  complaint: 'complaint',
  refund: 'refund',
  transfer: 'grave transfer',
  legal: 'legal',
  urgent: 'urgent',
  hardship: 'cannot afford',
  booking_status: 'booking status',
  payment_dispute: 'payment dispute',
  other: 'needs staff',
};

export const dynamic = 'force-dynamic';

type Params = { searchParams: Promise<{ c?: string }> };

const when = (iso: string) =>
  new Date(new Date(iso).getTime() + 2 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

/** GET /cemetery/messages — WhatsApp / SMS conversations with the assistant and staff, delivery problems, channel
 * settings and message wording (migration 197). */
export default async function CemeteryMessagesPage({ searchParams }: Params) {
  const ctx = await getCemeteryContext();
  if (!ctx) notFound();
  const { c } = await searchParams;
  const supabase = await getServerSupabaseClient();
  const [
    { data: conversations },
    { data: problems },
    { data: settings },
    { data: templates },
    { data: faqs },
    { data: languages },
  ] = await Promise.all([
    supabase
      .from('cemetery_conversations')
      .select(
        'id, channel, address, state, language, purchaser_id, last_message_at, handover_reason, cemetery_purchasers!cemetery_conversations_purchaser_id_org_id_fkey(full_name)',
      )
      .order('last_message_at', { ascending: false })
      .limit(100),
    supabase
      .from('cemetery_messages')
      .select('id, channel, address, purpose, status, block_reason, error, created_at')
      .in('status', ['blocked', 'failed'])
      .order('created_at', { ascending: false })
      .limit(20),
    supabase.from('cemetery_messaging_settings').select('*').eq('org_id', ctx.orgId).maybeSingle(),
    supabase.from('cemetery_message_templates').select('key, channel, language, body'),
    supabase
      .from('cemetery_assistant_faq')
      .select('topic, language, question, answer, active, approved_at')
      .eq('org_id', ctx.orgId)
      .order('topic'),
    supabase.from('cemetery_languages').select('code, name').order('code'),
  ]);
  type Conv = {
    id: string;
    channel: string;
    address: string;
    state: string;
    language: string;
    purchaser_id: string | null;
    last_message_at: string;
    handover_reason: string | null;
    cemetery_purchasers: { full_name: string } | null;
  };
  const convs = (conversations ?? []) as unknown as Conv[];
  const active = c && UUID.test(c) ? convs.find((x) => x.id === c) : undefined;
  const { data: history } = active
    ? await supabase
        .from('cemetery_messages')
        .select('id, direction, sender, body, status, block_reason, created_at')
        .eq('conversation_id', active.id)
        .order('created_at')
        .limit(300)
    : { data: [] };

  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Messages"
        subtitle="WhatsApp and SMS conversations. The assistant answers only from your records and hands over to staff; STOP, consent and quiet hours are always enforced."
      />
      <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
        <Panel title="Conversations" bodyClassName="p-0">
          {convs.length === 0 ? (
            <p className="px-4 py-4 text-sm text-muted-foreground">No conversations yet.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {convs.map((x) => (
                <li key={x.id}>
                  <Link
                    href={`/cemetery/messages?c=${x.id}`}
                    className={`block px-4 py-2 hover:bg-muted ${x.id === active?.id ? 'bg-muted' : ''}`}
                  >
                    <span className="font-medium">
                      {x.cemetery_purchasers?.full_name ?? x.address}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {x.channel} ·{' '}
                      {x.state === 'handover'
                        ? `with staff${x.handover_reason ? ` (${HANDOVER_LABEL[x.handover_reason] ?? x.handover_reason})` : ''}`
                        : x.state}{' '}
                      · {when(x.last_message_at)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel
          title={
            active
              ? (active.cemetery_purchasers?.full_name ?? active.address)
              : 'Choose a conversation'
          }
        >
          {active ? (
            <div className="space-y-4">
              <ul className="max-h-[28rem] space-y-2 overflow-y-auto text-sm">
                {(history ?? []).map((m) => (
                  <li
                    key={m.id}
                    className={`max-w-[85%] rounded-lg px-3 py-2 ${m.direction === 'inbound' ? 'bg-muted' : 'ml-auto bg-primary-soft'}`}
                  >
                    <p className="whitespace-pre-wrap">{m.body}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {m.sender} · {when(m.created_at)} · {m.status}
                      {m.block_reason ? ` (${m.block_reason})` : ''}
                    </p>
                  </li>
                ))}
              </ul>
              {ctx.canManage ? (
                <>
                  <ConversationControls
                    conversationId={active.id}
                    state={active.state}
                    language={active.language}
                  />
                  <ReplyForm conversationId={active.id} />
                </>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Select a conversation on the left.</p>
          )}
        </Panel>
      </div>
      {(problems ?? []).length ? (
        <Panel title="Not delivered">
          <ul className="space-y-1 text-xs">
            {(problems ?? []).map((m) => (
              <li key={m.id}>
                {when(m.created_at)} · {m.channel} {m.address} · {m.purpose} · {m.status}:{' '}
                {m.block_reason ?? m.error}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {ctx.canManage || ctx.canRecordPayments ? (
        <Panel
          title="Approved answers"
          description="The assistant gives these word for word. It never writes an answer itself; anything without an approved answer goes to staff."
        >
          <FaqEditor
            rows={(faqs ?? []) as FaqRow[]}
            languages={(languages ?? []) as { code: string; name: string }[]}
            canManage={ctx.canManage}
          />
        </Panel>
      ) : null}
      {ctx.canManage ? (
        <>
          <Panel
            title="Channels, quiet hours and assistant"
            description="No credentials are stored here: only the name of each server-side secret."
          >
            <MessagingSettingsForm
              initial={{
                smsProvider: settings?.sms_provider ?? 'mock',
                smsSenderId: settings?.sms_sender_id ?? '',
                smsSecretRef: settings?.sms_secret_ref ?? '',
                whatsappProvider: settings?.whatsapp_provider ?? 'mock',
                whatsappPhoneNumberId: settings?.whatsapp_phone_number_id ?? '',
                whatsappDisplayNumber: settings?.whatsapp_display_number ?? '',
                whatsappSecretRef: settings?.whatsapp_secret_ref ?? '',
                quietHoursStart: String(settings?.quiet_hours_start ?? '20:00'),
                quietHoursEnd: String(settings?.quiet_hours_end ?? '07:00'),
                assistantEnabled: settings?.assistant_enabled ?? false,
              }}
            />
          </Panel>
          <Panel title="Message wording">
            <TemplateEditor
              templates={
                (templates ?? []) as {
                  key: string;
                  channel: string;
                  language: string;
                  body: string;
                }[]
              }
            />
          </Panel>
        </>
      ) : null}
    </div>
  );
}
