'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { ErrorBox, Field, inputClass, sendJson } from '@/components/cemetery/formBits';

export interface FaqRow {
  topic: string;
  language: string;
  question: string;
  answer: string;
  active: boolean;
  approved_at: string;
}

/** Staff-approved answers the assistant may give word for word (migration 212). The assistant never writes an answer
 * itself: a question with no approved answer goes to a person. */
export function FaqEditor({
  rows,
  languages,
  canManage,
}: {
  rows: FaqRow[];
  languages: { code: string; name: string }[];
  canManage: boolean;
}) {
  const router = useRouter();
  const [topic, setTopic] = useState('');
  const [language, setLanguage] = useState('en');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [active, setActive] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function edit(r: FaqRow) {
    setTopic(r.topic);
    setLanguage(r.language);
    setQuestion(r.question);
    setAnswer(r.answer);
    setActive(r.active);
    setMessage(null);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    const r = await sendJson('/api/v1/cemetery/assistant/faq', 'POST', {
      topic,
      language,
      question,
      answer,
      active,
    });
    setBusy(false);
    if (!r.ok) return setError(r.message ?? 'Could not save the answer.');
    setMessage(active ? 'Answer published.' : 'Answer withdrawn.');
    router.refresh();
  }

  return (
    <div className="space-y-4">
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No approved answers yet. Until one is published, questions like opening hours or banking
          details are passed to staff.
        </p>
      ) : (
        <table className="w-full text-left text-sm" data-testid="faq-table">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-1 pr-3 font-medium">Topic</th>
              <th className="py-1 pr-3 font-medium">Language</th>
              <th className="py-1 pr-3 font-medium">Answer</th>
              <th className="py-1 font-medium" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.topic}-${r.language}`} className="border-t border-border align-top">
                <td className="py-1 pr-3">
                  {r.topic}
                  {r.active ? '' : ' (withdrawn)'}
                </td>
                <td className="py-1 pr-3">{r.language}</td>
                <td className="py-1 pr-3">{r.answer}</td>
                <td className="py-1">
                  {canManage ? (
                    <button
                      type="button"
                      className="text-xs text-primary underline"
                      onClick={() => edit(r)}
                    >
                      Edit
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {canManage ? (
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <ErrorBox message={error} />
          <Field label="Topic (e.g. opening_hours)">
            <input
              required
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="Language">
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className={inputClass}
            >
              {languages.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Question customers ask">
            <input
              required
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="Approved answer (sent word for word)">
            <textarea
              required
              rows={3}
              maxLength={700}
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              className={inputClass}
            />
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
            Published (the assistant may give this answer)
          </label>
          <div className="flex items-center gap-3">
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? 'Saving…' : 'Save answer'}
            </Button>
            {message ? (
              <span role="status" className="text-sm">
                {message}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground sm:col-span-2">
            Only publish information the park has confirmed: hours, directions, banking details and
            policies. Saving records you as the approver.
          </p>
        </form>
      ) : null}
    </div>
  );
}
