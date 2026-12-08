#!/usr/bin/env node
// Load official municipal tariff schedules into public.municipal_tariff_schedules (migration 224).
//
//   node scripts/municipal-tariffs/import-municipal-tariffs.mjs [file.json] [--dry-run]
//   node scripts/municipal-tariffs/import-municipal-tariffs.mjs --verify <municipality>:<service>:<tariff_code>:<effective_from> --by "<full name>"
//
// Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for the target project. Imports are
// UNVERIFIED (verified_at null): the reconciliation engine ignores them. --verify marks ONE schedule
// verified, naming the person who checked every figure and the pro-rating rule against the source.
// Never run --verify on someone else's behalf. Idempotent: re-importing updates figures of an
// unverified schedule and refuses to change a verified one (un-verify it in SQL first, deliberately).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(2);
}
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const value = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const rest = async (path, init = {}) => {
  const r = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

if (flag('--verify')) {
  const target = value('--verify');
  const by = value('--by');
  const [municipality, service, code, from] = String(target ?? '').split(':');
  if (!municipality || !service || !code || !from || !by || by.trim().length < 2) {
    console.error(
      'Usage: --verify <municipality>:<service>:<tariff_code>:<YYYY-MM-DD> --by "<full name>"',
    );
    process.exit(2);
  }
  const q = `municipal_tariff_schedules?municipality_code=eq.${municipality}&service=eq.${service}&tariff_code=eq.${encodeURIComponent(code)}&effective_from=eq.${from}`;
  const rows = await rest(`${q}&verified_at=is.null`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ verified_at: new Date().toISOString(), verified_by: by.trim() }),
  });
  console.log(
    rows.length
      ? `verified ${target} (by ${by.trim()})`
      : `nothing to verify for ${target} (missing or already verified)`,
  );
  process.exit(rows.length ? 0 : 1);
}

const here = dirname(fileURLToPath(import.meta.url));
const file = args.find((a) => a.endsWith('.json')) ?? join(here, 'schedules.json');
const { schedules } = JSON.parse(readFileSync(file, 'utf8'));
let created = 0;
let updated = 0;
let locked = 0;
for (const s of schedules) {
  const row = {
    municipality_code: s.municipality_code,
    service: s.service,
    tariff_code: s.tariff_code,
    customer_category: s.customer_category,
    effective_from: s.effective_from,
    effective_to: s.effective_to ?? null,
    vat_inclusive: s.vat_inclusive,
    threshold_basis: s.threshold_basis,
    blocks: s.blocks,
    source_title: s.source_title,
    source_url: s.source_url ?? null,
    source_page: s.source_page ?? null,
    notes: s.notes ?? null,
  };
  const q = `municipal_tariff_schedules?municipality_code=eq.${row.municipality_code}&service=eq.${row.service}&tariff_code=eq.${encodeURIComponent(row.tariff_code)}&effective_from=eq.${row.effective_from}`;
  const [existing] = await rest(`${q}&select=id,verified_at`);
  const label = `${row.municipality_code}:${row.service}:${row.tariff_code}:${row.effective_from}`;
  if (flag('--dry-run')) {
    console.log(`${existing ? 'would update' : 'would create'} ${label}`);
    continue;
  }
  if (existing?.verified_at) {
    locked++;
    console.log(`unchanged (verified) ${label}`);
  } else if (existing) {
    await rest(`${q}&verified_at=is.null`, { method: 'PATCH', body: JSON.stringify(row) });
    updated++;
    console.log(`updated (unverified) ${label}`);
  } else {
    await rest('municipal_tariff_schedules', { method: 'POST', body: JSON.stringify(row) });
    created++;
    console.log(`created (unverified) ${label}`);
  }
}
console.log(JSON.stringify({ created, updated, unchangedVerified: locked }));
