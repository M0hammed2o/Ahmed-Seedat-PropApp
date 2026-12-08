import { PageHeader } from '@/components/ui/PageHeader';
import { ConversationsClient } from '@/components/conversations/ConversationsClient';
import { resolvePortalSession } from '@/lib/orgSession';

/**
 * /conversations -- tenant WhatsApp conversations (migration 219): the inbox where staff read every message the
 * assistant handled, take a conversation over, reply and hand it back; the queue of assistant actions waiting for a
 * manager's approval; and the organisation's messaging and assistant settings. Data is loaded client-side from the
 * /api/v1/conversations, /api/v1/assistant-actions and tenant-messaging-settings routes, all RLS-scoped.
 */
export default async function ConversationsPage() {
  const session = await resolvePortalSession();
  const membership = session?.organizations.find((m) => m.status === 'active') ?? null;
  const role = membership?.role ?? 'viewer';
  return (
    <div className="space-y-5 animate-rise">
      <PageHeader
        title="Conversations"
        subtitle="Tenant WhatsApp messages, the assistant's replies and actions, and approvals."
      />
      {membership ? (
        <ConversationsClient
          orgId={membership.orgId}
          canReply={['agent', 'manager', 'principal'].includes(role)}
          canManage={['manager', 'principal'].includes(role)}
        />
      ) : (
        <p className="text-sm text-light-textMuted dark:text-dark-textMuted">
          You are not an active member of an organisation.
        </p>
      )}
    </div>
  );
}
