'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Panel } from '@/components/ui/Panel';
import { SimpleTabs } from '@/components/ui/SimpleTabs';

// Staff UI for tenant messaging (migrations 219 and 221). Everything shown comes from the RLS-scoped API routes;
// buttons only appear for roles the database will accept (and the database checks again).

interface ConversationSummary {
  id: string;
  tenantName: string | null;
  state: 'assistant' | 'handover' | 'closed';
  handoverReason: string | null;
  lastMessageAt: string;
  windowOpen: boolean;
}

interface ThreadMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  sender: 'tenant' | 'assistant' | 'staff' | 'system';
  body: string;
  intent: string | null;
  status: string;
  error: string | null;
  created_at: string;
}

interface ActionRow {
  id: string;
  kind: string;
  status: string;
  source: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  created_at: string;
  executed_at?: string | null;
  tenants?: { full_name: string } | null;
}

interface TenantPanel {
  phone: string;
  property: string | null;
  unit: string | null;
  leaseStatus: string | null;
  leaseEnds: string | null;
  rentAmount: number | null;
  openTickets: number;
  consent: string;
  language: string;
  remindersEnabled: boolean;
  assistantEnabled: boolean;
}

interface DeliveryRow {
  id: string;
  to: string;
  template: string | null;
  kind: string | null;
  status: 'dead_letter' | 'retrying';
  reason: string | null;
  error: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string;
  requeueable: boolean;
}

interface WhatsAppStatus {
  provider: 'meta' | 'mock';
  liveDelivery: boolean;
  config: Record<string, boolean | string>;
  uatRedirectActive: boolean;
  templates: { name: string; approved: boolean }[];
  delivery7d: Record<string, number>;
  jobs: { name: string; lastStatus: string | null; lastRunAt: string | null }[];
}

type Settings = Record<string, string | number | boolean | null>;

const STATE_LABEL: Record<string, string> = {
  assistant: 'Assistant',
  handover: 'Needs a person',
  closed: 'Closed',
};

const REASON_LABEL: Record<string, string> = {
  opted_out: 'Tenant opted out (STOP)',
  window_closed: '24-hour reply window closed',
  template_not_approved: 'Template not approved',
  retries_exhausted: 'Failed after 5 attempts',
  permanent_provider_error: 'Rejected by WhatsApp',
  not_retryable: 'Could not be retried',
  missing_payload: 'Message details missing',
  send_failed: 'Send failed',
};

const fieldClass =
  'w-full rounded-md border border-light-border bg-transparent p-2 dark:border-dark-border';
const muted = 'text-light-textMuted dark:text-dark-textMuted';

function when(iso: string): string {
  return new Date(iso).toLocaleString('en-ZA', { dateStyle: 'medium', timeStyle: 'short' });
}

function label(s: string): string {
  return s.replace(/_/g, ' ');
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
  return body as T;
}

export function ConversationsClient({
  orgId,
  canReply,
  canManage,
}: {
  orgId: string;
  canReply: boolean;
  canManage: boolean;
}) {
  return (
    <SimpleTabs
      tabs={[
        { label: 'Inbox', content: <Inbox orgId={orgId} canReply={canReply} /> },
        { label: 'Approvals', content: <Approvals orgId={orgId} canManage={canManage} /> },
        { label: 'Activity', content: <Activity orgId={orgId} /> },
        ...(canManage ? [{ label: 'Delivery', content: <Delivery orgId={orgId} /> }] : []),
        { label: 'Settings', content: <SettingsForm orgId={orgId} canManage={canManage} /> },
      ]}
    />
  );
}

function Inbox({ orgId, canReply }: { orgId: string; canReply: boolean }) {
  const [filter, setFilter] = useState<'handover' | 'assistant' | 'closed' | ''>('handover');
  const [list, setList] = useState<ConversationSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ orgId, ...(filter ? { state: filter } : {}) });
      const data = await api<{ conversations: ConversationSummary[] }>(
        `/api/v1/conversations?${qs}`,
      );
      setList(data.conversations);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load conversations.');
    }
  }, [orgId, filter]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
      {/* On a phone the open thread replaces the list (Back returns to it); side by side from lg up. */}
      <div className={selected ? 'hidden lg:block' : ''}>
        <Panel title="Conversations" bodyClassName="p-0">
          <div className="flex flex-wrap gap-1 border-b border-light-border p-2 text-xs dark:border-dark-border">
            {(['handover', 'assistant', 'closed', ''] as const).map((f) => (
              <button
                key={f || 'all'}
                type="button"
                onClick={() => setFilter(f)}
                aria-pressed={filter === f}
                className={`min-h-[36px] rounded px-3 py-1 ${filter === f ? 'bg-light-accent text-white dark:bg-dark-accent' : ''}`}
              >
                {f ? STATE_LABEL[f] : 'All'}
              </button>
            ))}
          </div>
          {error ? <p className="p-4 text-sm text-red-600">{error}</p> : null}
          {list.length === 0 && !error ? (
            <p className={`p-4 text-sm ${muted}`}>No conversations.</p>
          ) : null}
          <ul>
            {list.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => setSelected(c.id)}
                  className={`w-full border-b border-light-border px-4 py-3 text-left text-sm dark:border-dark-border ${selected === c.id ? 'bg-light-surface dark:bg-dark-surface' : ''}`}
                >
                  <div className="font-medium">{c.tenantName ?? 'Tenant'}</div>
                  <div className={`text-xs ${muted}`}>
                    {STATE_LABEL[c.state]}
                    {c.handoverReason ? ` · ${label(c.handoverReason)}` : ''} ·{' '}
                    {when(c.lastMessageAt)}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
      {selected ? (
        <div>
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="mb-2 min-h-[36px] text-sm underline lg:hidden"
          >
            ← Back to conversations
          </button>
          <Thread id={selected} canReply={canReply} onChanged={load} />
        </div>
      ) : (
        <div className="hidden lg:block">
          <Panel title="Select a conversation">
            <p className={`text-sm ${muted}`}>
              Conversations the assistant handed to a person are listed first.
            </p>
          </Panel>
        </div>
      )}
    </div>
  );
}

function TenantContextCard({ t }: { t: TenantPanel }) {
  const rows: [string, string][] = [
    ['Property', [t.unit, t.property].filter(Boolean).join(', ') || '—'],
    [
      'Lease',
      t.leaseStatus
        ? `${t.leaseStatus}${t.leaseEnds ? `, ends ${t.leaseEnds}` : ''}`
        : 'none linked',
    ],
    ['Open repairs', String(t.openTickets)],
    ['WhatsApp', t.phone],
    [
      'Consent',
      t.consent === 'granted'
        ? 'recorded'
        : t.consent === 'withdrawn'
          ? 'withdrawn'
          : 'not recorded',
    ],
    ['Language', t.language === 'zu' ? 'isiZulu (replies in English for now)' : 'English'],
    [
      'Preferences',
      `${t.remindersEnabled ? 'reminders on' : 'reminders off'}, ${t.assistantEnabled ? 'assistant on' : 'assistant off'}`,
    ],
  ];
  return (
    <dl className="mb-4 grid grid-cols-1 gap-x-4 gap-y-1 rounded-md border border-light-border p-3 text-xs sm:grid-cols-2 dark:border-dark-border">
      {rows.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-2 sm:block">
          <dt className={muted}>{k}</dt>
          <dd className="font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Thread({
  id,
  canReply,
  onChanged,
}: {
  id: string;
  canReply: boolean;
  onChanged: () => void;
}) {
  const [data, setData] = useState<{
    conversation: ConversationSummary;
    messages: ThreadMessage[];
    actions: ActionRow[];
    tenantContext?: TenantPanel;
  } | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api(`/api/v1/conversations/${id}`));
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not load the conversation.');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function setState(state: 'assistant' | 'handover' | 'closed') {
    setBusy(true);
    try {
      await api(`/api/v1/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ state }),
      });
      await load();
      onChanged();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not change the conversation.');
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (!draft.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await api(`/api/v1/conversations/${id}/reply`, {
        method: 'POST',
        body: JSON.stringify({ body: draft }),
      });
      setDraft('');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'The reply could not be sent.');
    } finally {
      await load();
      onChanged();
      setBusy(false);
    }
  }

  if (!data)
    return (
      <Panel title="Loading…">{notice ? <p className="text-sm">{notice}</p> : <span />}</Panel>
    );
  const c = data.conversation;
  return (
    <Panel
      title={c.tenantName ?? 'Tenant'}
      description={`${STATE_LABEL[c.state]}${c.windowOpen ? ' · reply window open' : ' · reply window closed (24 h since their last message)'}`}
      actions={
        canReply ? (
          <div className="flex flex-wrap gap-2">
            {c.state !== 'handover' ? (
              <Button size="sm" onClick={() => void setState('handover')} disabled={busy}>
                Take over
              </Button>
            ) : (
              <Button size="sm" onClick={() => void setState('assistant')} disabled={busy}>
                Hand back to assistant
              </Button>
            )}
            {c.state !== 'closed' ? (
              <Button size="sm" onClick={() => void setState('closed')} disabled={busy}>
                Close
              </Button>
            ) : null}
          </div>
        ) : null
      }
    >
      {data.tenantContext ? <TenantContextCard t={data.tenantContext} /> : null}
      <ol className="max-h-[60vh] space-y-2 overflow-y-auto lg:max-h-[480px]">
        {data.messages.map((m) => (
          <li
            key={m.id}
            className={`max-w-[90%] rounded-lg px-3 py-2 text-sm sm:max-w-[85%] ${m.direction === 'inbound' ? 'bg-light-surface dark:bg-dark-surface' : 'ml-auto bg-light-accent/10 dark:bg-dark-accent/20'}`}
          >
            <div className="whitespace-pre-wrap break-words">{m.body}</div>
            <div className={`mt-1 text-[11px] ${muted}`}>
              {m.sender}
              {m.intent ? ` · ${label(m.intent)}` : ''} · {when(m.created_at)}
              {m.status === 'failed' && m.error === 'queued_for_retry' ? (
                <span className="font-medium text-amber-700 dark:text-amber-400">
                  {' '}
                  · not delivered yet, retrying automatically (see Delivery)
                </span>
              ) : m.status === 'failed' ? (
                <span className="font-medium text-red-600">
                  {' '}
                  · NOT SENT ({label(m.error ?? 'failed')})
                </span>
              ) : null}
              {m.status === 'skipped' && m.error === 'window_closed'
                ? ' · not sent: reply window closed'
                : ''}
            </div>
          </li>
        ))}
      </ol>
      {data.actions.length ? (
        <div className="mt-4 border-t border-light-border pt-3 text-xs dark:border-dark-border">
          <div className="mb-1 font-medium">Assistant actions</div>
          <ul className="space-y-1">
            {data.actions.map((a) => (
              <li key={a.id}>
                {label(a.kind)} — <ActionStatus status={a.status} /> · {when(a.created_at)}
                {describeResult(a) ? ` · ${describeResult(a)}` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {canReply ? (
        <div className="mt-4 space-y-2">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={3}
            maxLength={4096}
            aria-label="Reply"
            placeholder={
              c.windowOpen
                ? 'Reply on WhatsApp…'
                : 'The tenant must message first (WhatsApp 24-hour rule).'
            }
            disabled={!c.windowOpen || busy}
            className={`${fieldClass} text-sm`}
          />
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span className={`text-xs ${muted}`}>
              Replying takes the conversation over; the assistant stays quiet until you hand it
              back.
            </span>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void send()}
              disabled={!c.windowOpen || busy || !draft.trim()}
            >
              Send
            </Button>
          </div>
        </div>
      ) : null}
      {notice ? <p className="mt-2 text-sm text-red-600">{notice}</p> : null}
    </Panel>
  );
}

function ActionStatus({ status }: { status: string }) {
  const tone =
    status === 'failed'
      ? 'text-red-600'
      : status === 'executed'
        ? 'text-green-700 dark:text-green-400'
        : status === 'proposed'
          ? 'text-amber-700 dark:text-amber-400'
          : '';
  return <span className={`font-medium ${tone}`}>{status}</span>;
}

function describeResult(a: ActionRow): string {
  const r = a.result ?? {};
  if (typeof r.error === 'string') return r.error;
  if (a.kind === 'add_maintenance_photo') {
    if (r.downloaded) return 'photo attached to the repair';
    if (r.reason === 'no_open_ticket') return 'no open repair to attach it to';
    if (typeof r.reason === 'string') return `photo not stored (${label(r.reason)})`;
  }
  if (a.kind === 'send_overdue_reminders' && typeof r.sent === 'number') {
    return `${r.sent} sent, ${String(r.skipped ?? 0)} skipped`;
  }
  if (a.kind === 'send_tenant_update' && typeof r.whatsappSent === 'number') {
    return `announcement posted, ${r.whatsappSent} WhatsApp sent, ${String(r.outsideWindow ?? 0)} outside the 24-hour window`;
  }
  if (typeof r.scheduledAt === 'string') return `scheduled for ${when(r.scheduledAt)}`;
  if (typeof r.ticketId === 'string') return 'repair ticket created';
  return '';
}

function Approvals({ orgId, canManage }: { orgId: string; canManage: boolean }) {
  const [rows, setRows] = useState<ActionRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [dates, setDates] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const data = await api<{ actions: ActionRow[] }>(
        `/api/v1/assistant-actions?orgId=${orgId}&status=proposed`,
      );
      setRows(data.actions);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not load approvals.');
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function decide(a: ActionRow, approve: boolean) {
    try {
      const date = dates[a.id];
      const out = await api<{ status: string; result?: Record<string, unknown> }>(
        `/api/v1/assistant-actions/${a.id}/decide`,
        {
          method: 'POST',
          body: JSON.stringify({
            approve,
            ...(approve && a.kind === 'inspection_request' && date
              ? { scheduledAt: new Date(date).toISOString() }
              : {}),
          }),
        },
      );
      const detail = describeResult({ ...a, status: out.status, result: out.result ?? null });
      setNotice(`Action ${out.status}${detail ? `: ${detail}` : ''}.`);
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not record the decision.');
    }
  }

  return (
    <Panel
      title="Waiting for approval"
      description="Actions the assistant or copilot prepared. Nothing runs until a manager approves it."
    >
      {rows.length === 0 ? (
        <p className={`text-sm ${muted}`}>Nothing is waiting for approval.</p>
      ) : (
        <ul className="divide-y divide-light-border dark:divide-dark-border">
          {rows.map((a) => (
            <li
              key={a.id}
              className="flex flex-col gap-3 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="font-medium">
                  {label(a.kind)}
                  {a.tenants?.full_name ? ` — ${a.tenants.full_name}` : ''}
                  {typeof a.payload.propertyName === 'string' ? ` — ${a.payload.propertyName}` : ''}
                </div>
                {typeof a.payload.message === 'string' ? (
                  <div className="mt-1 whitespace-pre-wrap break-words rounded bg-light-surface p-2 text-xs dark:bg-dark-surface">
                    {a.payload.message}
                  </div>
                ) : null}
                <div className={`text-xs ${muted}`}>
                  {typeof a.payload.summary === 'string' ? `${a.payload.summary} · ` : ''}
                  {Array.isArray(a.payload.scheduleIds)
                    ? `${a.payload.scheduleIds.length} rent payments · `
                    : ''}
                  {label(a.source)} · {when(a.created_at)}
                </div>
              </div>
              {canManage ? (
                <div className="flex flex-wrap items-center gap-2">
                  {a.kind === 'inspection_request' ? (
                    <label className="text-xs">
                      <span className="sr-only">Inspection date and time</span>
                      <input
                        type="datetime-local"
                        value={dates[a.id] ?? ''}
                        onChange={(e) => setDates({ ...dates, [a.id]: e.target.value })}
                        className="rounded-md border border-light-border bg-transparent p-1 dark:border-dark-border"
                        title="Optional: approve with a date to schedule it and tell the tenant"
                      />
                    </label>
                  ) : null}
                  <Button size="sm" variant="primary" onClick={() => void decide(a, true)}>
                    Approve
                  </Button>
                  <Button size="sm" onClick={() => void decide(a, false)}>
                    Reject
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {notice ? <p className="mt-2 text-sm">{notice}</p> : null}
    </Panel>
  );
}

function Activity({ orgId }: { orgId: string }) {
  const [rows, setRows] = useState<ActionRow[]>([]);
  const [status, setStatus] = useState<'executed' | 'failed' | 'rejected'>('executed');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api<{ actions: ActionRow[] }>(`/api/v1/assistant-actions?orgId=${orgId}&status=${status}`)
      .then((d) => {
        setRows(d.actions);
        setNotice(null);
      })
      .catch((e) => setNotice(e instanceof Error ? e.message : 'Could not load activity.'));
  }, [orgId, status]);

  return (
    <Panel
      title="Assistant activity"
      description="Everything the assistant and copilot did or tried, newest first. Each entry is also in the audit log."
    >
      <div className="mb-3 flex flex-wrap gap-1 text-xs">
        {(['executed', 'failed', 'rejected'] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={status === s}
            onClick={() => setStatus(s)}
            className={`min-h-[36px] rounded px-3 py-1 ${status === s ? 'bg-light-accent text-white dark:bg-dark-accent' : ''}`}
          >
            {s === 'executed' ? 'Done' : s === 'failed' ? 'Failed' : 'Rejected'}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className={`text-sm ${muted}`}>Nothing here.</p>
      ) : (
        <ul className="divide-y divide-light-border text-sm dark:divide-dark-border">
          {rows.map((a) => (
            <li key={a.id} className="py-2">
              <div className="font-medium">
                {label(a.kind)}
                {a.tenants?.full_name ? ` — ${a.tenants.full_name}` : ''}
              </div>
              <div className={`text-xs ${muted}`}>
                <ActionStatus status={a.status} /> · {label(a.source)} ·{' '}
                {when(a.executed_at ?? a.created_at)}
                {describeResult(a) ? ` · ${describeResult(a)}` : ''}
              </div>
            </li>
          ))}
        </ul>
      )}
      {notice ? <p className="mt-2 text-sm text-red-600">{notice}</p> : null}
    </Panel>
  );
}

function Delivery({ orgId }: { orgId: string }) {
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [rows, setRows] = useState<DeliveryRow[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, d] = await Promise.all([
        api<{ status: WhatsAppStatus }>(`/api/v1/organizations/${orgId}/whatsapp-status`),
        api<{ messages: DeliveryRow[] }>(`/api/v1/organizations/${orgId}/whatsapp-delivery`),
      ]);
      setStatus(s.status);
      setRows(d.messages);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not load delivery status.');
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function requeue(id: string) {
    try {
      await api(`/api/v1/whatsapp-messages/${id}/requeue`, { method: 'POST' });
      setNotice('Re-queued: it will be sent on the next outbox run (within 5 minutes).');
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not re-queue.');
    }
  }

  const approved = status?.templates.filter((t) => t.approved).length ?? 0;
  return (
    <div className="space-y-4">
      <Panel
        title="WhatsApp status"
        description="What the server will actually do for this organisation."
      >
        {status ? (
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <div className="font-medium">
                {status.liveDelivery
                  ? 'Live: messages are sent through Meta'
                  : 'Not live: test mode, nothing is sent'}
              </div>
              <div className={`text-xs ${muted}`}>
                Access token {status.config.accessToken ? 'set' : 'missing'} · phone number id{' '}
                {status.config.phoneNumberId ? 'set' : 'missing'} · webhook secret{' '}
                {status.config.webhookSecret ? 'set' : 'missing'} · template language{' '}
                {String(status.config.templateLanguage)}
                {status.uatRedirectActive ? ' · UAT redirect active' : ''}
              </div>
            </div>
            <div className="text-xs">
              <div>
                Templates approved: {approved} of {status.templates.length}
              </div>
              <div>
                Last 7 days: {status.delivery7d.read ?? 0} read, {status.delivery7d.delivered ?? 0}{' '}
                delivered, {status.delivery7d.sent ?? 0} sent, {status.delivery7d.queued ?? 0}{' '}
                waiting, {status.delivery7d.deadLettered ?? 0} undeliverable
              </div>
              {status.jobs.map((j) => (
                <div key={j.name}>
                  {j.name}:{' '}
                  {j.lastRunAt ? `${j.lastStatus} ${when(j.lastRunAt)}` : 'no run recorded yet'}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <p className={`text-sm ${muted}`}>Loading…</p>
        )}
      </Panel>
      <Panel
        title="Failed and retrying messages (30 days)"
        description="Retries run automatically (after 1, 2, 4 and 8 minutes). After 5 attempts a message is marked undeliverable; a template message can be re-queued once the cause is fixed."
      >
        {rows.length === 0 ? (
          <p className={`text-sm ${muted}`}>No failed or retrying messages.</p>
        ) : (
          <ul className="divide-y divide-light-border text-sm dark:divide-dark-border">
            {rows.map((m) => (
              <li
                key={m.id}
                className="flex flex-col gap-2 py-2 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <div className="font-medium">
                    {m.template ? label(m.template) : 'Reply'} → {m.to}
                  </div>
                  <div className={`text-xs ${muted}`}>
                    {m.status === 'retrying'
                      ? `Retrying (attempt ${m.attempts}${m.nextAttemptAt ? `, next ${when(m.nextAttemptAt)}` : ''})`
                      : (REASON_LABEL[m.reason ?? ''] ?? label(m.reason ?? 'failed'))}
                    {m.error ? ` · ${m.error}` : ''} · {when(m.createdAt)}
                  </div>
                </div>
                {m.requeueable ? (
                  <Button size="sm" onClick={() => void requeue(m.id)}>
                    Re-queue
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {notice ? <p className="mt-2 text-sm">{notice}</p> : null}
      </Panel>
    </div>
  );
}

const BOOL_FIELDS: [string, string][] = [
  ['rentDueRemindersEnabled', 'Rent due reminders'],
  ['overdueNoticesEnabled', 'Overdue rent notices'],
  ['leaseExpiryRemindersEnabled', 'Lease expiry reminders'],
  [
    'maintenanceRequiresApproval',
    'Repairs reported on WhatsApp need approval (urgent ones never wait)',
  ],
  ['inspectionRequiresApproval', 'Inspection requests need approval'],
  ['documentLinksEnabled', 'Send 15-minute document links on WhatsApp'],
  ['notifyTenantOnActionCompletion', 'Tell the tenant when their request is approved or declined'],
  [
    'requireRecordedConsent',
    'Only send automatic WhatsApp notices to tenants with recorded consent (recommended)',
  ],
  [
    'autoOverdueReminders',
    'Let managers send overdue reminders from the copilot without a separate approval',
  ],
];
const NUMBER_FIELDS: [string, string, number, number][] = [
  ['rentDueDaysBefore', 'Days before rent is due', 1, 14],
  ['overdueNoticeMaxDays', 'Send overdue notices automatically up to this many days late', 1, 90],
  ['leaseExpiryDaysBefore', 'Days before a lease ends', 7, 90],
  ['inboundMessagesPerHour', 'Automatic replies per tenant per hour', 5, 200],
];

function SettingsForm({ orgId, canManage }: { orgId: string; canManage: boolean }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api<{ settings: Settings }>(`/api/v1/organizations/${orgId}/tenant-messaging-settings`)
      .then((d) => setSettings(d.settings))
      .catch((e) => setNotice(e instanceof Error ? e.message : 'Could not load settings.'));
  }, [orgId]);

  async function save() {
    if (!settings) return;
    try {
      const d = await api<{ settings: Settings }>(
        `/api/v1/organizations/${orgId}/tenant-messaging-settings`,
        {
          method: 'PUT',
          body: JSON.stringify(settings),
        },
      );
      setSettings(d.settings);
      setNotice('Saved.');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not save.');
    }
  }

  if (!settings)
    return (
      <Panel title="Settings">{notice ? <p className="text-sm">{notice}</p> : <span />}</Panel>
    );
  const set = (k: string, v: string | number | boolean | null) =>
    setSettings({ ...settings, [k]: v });
  return (
    <Panel
      title="Tenant messaging and assistant"
      description={canManage ? 'Managers can change these.' : 'Only managers can change these.'}
    >
      <div className="grid gap-4 text-sm md:grid-cols-2">
        <label className="space-y-1">
          <span className="font-medium">WhatsApp assistant</span>
          <select
            disabled={!canManage}
            value={String(settings.assistantMode)}
            onChange={(e) => set('assistantMode', e.target.value)}
            className={fieldClass}
          >
            <option value="off">Off (messages go to the inbox only)</option>
            <option value="rules">On: keyword rules (no AI)</option>
            <option value="ai">On: AI understanding (needs an AI budget)</option>
          </select>
        </label>
        <label className="space-y-1">
          <span className="font-medium">Dashboard copilot</span>
          <select
            disabled={!canManage}
            value={String(settings.copilotMode)}
            onChange={(e) => set('copilotMode', e.target.value)}
            className={fieldClass}
          >
            <option value="off">Off</option>
            <option value="rules">Keyword rules (no AI)</option>
            <option value="ai">AI understanding (needs an AI budget)</option>
          </select>
        </label>
        {NUMBER_FIELDS.map(([k, text, min, max]) => (
          <label key={k} className="space-y-1">
            <span className="font-medium">{text}</span>
            <input
              type="number"
              min={min}
              max={max}
              disabled={!canManage}
              value={Number(settings[k])}
              onChange={(e) => set(k, Number(e.target.value))}
              className={fieldClass}
            />
          </label>
        ))}
        <label className="space-y-1">
          <span className="font-medium">
            Remove conversation text older than (days, 30–3650; empty = keep)
          </span>
          <input
            type="number"
            min={30}
            max={3650}
            disabled={!canManage}
            placeholder="Keep"
            value={
              settings.conversationRetentionDays == null
                ? ''
                : Number(settings.conversationRetentionDays)
            }
            onChange={(e) =>
              set(
                'conversationRetentionDays',
                e.target.value === '' ? null : Number(e.target.value),
              )
            }
            className={fieldClass}
          />
          <span className="block text-xs text-muted-foreground">
            Message text is replaced with a note. That a message was sent, and every repair, payment
            and approval record, is kept.
          </span>
        </label>
        {BOOL_FIELDS.map(([k, text]) => (
          <label key={k} className="flex min-h-[36px] items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              disabled={!canManage}
              checked={Boolean(settings[k])}
              onChange={(e) => set(k, e.target.checked)}
            />
            <span>{text}</span>
          </label>
        ))}
        <label className="space-y-1 md:col-span-2">
          <span className="font-medium">Message when a person takes over (optional)</span>
          <textarea
            maxLength={500}
            rows={2}
            disabled={!canManage}
            value={String(settings.handoverMessage ?? '')}
            onChange={(e) => set('handoverMessage', e.target.value || null)}
            className={fieldClass}
          />
        </label>
      </div>
      {canManage ? (
        <div className="mt-4">
          <Button variant="primary" size="sm" onClick={() => void save()}>
            Save settings
          </Button>
        </div>
      ) : null}
      {notice ? <p className="mt-2 text-sm">{notice}</p> : null}
    </Panel>
  );
}
