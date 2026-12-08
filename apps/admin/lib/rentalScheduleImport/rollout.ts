// Workbook import rollout (TD-107 / TD-114 production-safety control, 2026-12-08).
//
// Reading a workbook runs in a memory-capped worker (TD-107), but whether the production instance has the
// headroom for it depends on its RAM, which is not verified yet. Staging a workbook is therefore controlled
// on the server, per organisation:
//   RENTAL_SCHEDULE_IMPORT_MODE = enabled    every organisation may stage workbooks
//                               = allowlist  only the organisations in RENTAL_SCHEDULE_IMPORT_ORG_IDS
//                                            (comma-separated organisation ids)
//                               = disabled   nobody
// Unset: 'enabled' only when NODE_ENV is exactly 'development' or 'test' and the process is not on Render;
// everywhere else 'allowlist' (an empty list means nobody). NODE_ENV is read at runtime and a host can set any
// value, so anything unexpected fails closed (independent review, 2026-12-08). Any other mode value: 'disabled'. Viewing, committing and reverting imports that were
// already staged are not affected; they do not read a workbook.

export type WorkbookImportMode = 'enabled' | 'allowlist' | 'disabled';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function workbookImportRollout(env: Record<string, string | undefined> = process.env): {
  mode: WorkbookImportMode;
  orgIds: ReadonlySet<string>;
} {
  const raw = (env.RENTAL_SCHEDULE_IMPORT_MODE ?? '').trim().toLowerCase();
  let mode: WorkbookImportMode;
  if (raw === 'enabled' || raw === 'allowlist' || raw === 'disabled') mode = raw;
  else if (raw === '') {
    const localRuntime =
      (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') && env.RENDER !== 'true';
    mode = localRuntime ? 'enabled' : 'allowlist';
  } else mode = 'disabled';
  const orgIds = new Set(
    (env.RENTAL_SCHEDULE_IMPORT_ORG_IDS ?? '')
      .split(',')
      .map((id) => id.trim().toLowerCase())
      .filter((id) => UUID.test(id)),
  );
  return { mode, orgIds };
}

export function workbookImportAllowedFor(
  orgId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const { mode, orgIds } = workbookImportRollout(env);
  return mode === 'enabled' || (mode === 'allowlist' && orgIds.has(orgId.toLowerCase()));
}
