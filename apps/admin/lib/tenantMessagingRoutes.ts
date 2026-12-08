import 'server-only';
import { NextResponse } from 'next/server';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { getServerSupabaseClient } from '@/lib/supabase/server';
import { ConversationError } from '@/lib/tenantConversations';

// Shared plumbing for the tenant-messaging staff routes (conversations, assistant actions, settings).

export async function requireUser(): Promise<
  { ok: true; supabase: SupabaseClient; user: User } | { ok: false; response: NextResponse }
> {
  const supabase = await getServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: { code: 'unauthenticated', message: 'Sign in required.' } },
        { status: 401 },
      ),
    };
  }
  return { ok: true, supabase, user };
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

export function errorResponse(err: unknown, context: string): NextResponse {
  if (err instanceof ConversationError) {
    const status =
      err.code === 'not_found'
        ? 404
        : err.code === 'forbidden'
          ? 403
          : err.code === 'window_closed' || err.code === 'already_decided'
            ? 409
            : err.code === 'send_failed'
              ? 502
              : 400;
    return NextResponse.json({ error: { code: err.code, message: err.message } }, { status });
  }
  console.error(`[${context}]`, err instanceof Error ? err.message : String(err));
  return NextResponse.json(
    { error: { code: 'server_error', message: 'Something went wrong. Please try again.' } },
    { status: 500 },
  );
}
