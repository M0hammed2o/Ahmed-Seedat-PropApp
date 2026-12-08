import { describe, expect, it } from 'vitest';
import { workbookImportAllowedFor, workbookImportRollout } from '../rollout';

const ORG_A = '0b5e7a52-6a3c-4d38-9a51-2f7d3c1e9a01';
const ORG_B = '7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';

describe('workbook import rollout', () => {
  it('a production runtime with nothing configured lets nobody stage workbooks', () => {
    const env = { NODE_ENV: 'production' };
    expect(workbookImportRollout(env).mode).toBe('allowlist');
    expect(workbookImportAllowedFor(ORG_A, env)).toBe(false);
  });

  it('any unexpected or missing NODE_ENV fails closed (independent review, 2026-12-08)', () => {
    for (const NODE_ENV of [undefined, 'staging', 'Production', ' production', '']) {
      expect(workbookImportAllowedFor(ORG_A, { NODE_ENV }), String(NODE_ENV)).toBe(false);
    }
    expect(workbookImportAllowedFor(ORG_A, { NODE_ENV: 'development', RENDER: 'true' })).toBe(
      false,
    );
  });

  it('only development and tests default to enabled', () => {
    expect(workbookImportAllowedFor(ORG_A, { NODE_ENV: 'development' })).toBe(true);
    expect(workbookImportAllowedFor(ORG_A, { NODE_ENV: 'test' })).toBe(true);
  });

  it('allowlist admits only the listed organisations (case and spaces ignored, bad ids dropped)', () => {
    const env = {
      NODE_ENV: 'production',
      RENTAL_SCHEDULE_IMPORT_MODE: ' Allowlist ',
      RENTAL_SCHEDULE_IMPORT_ORG_IDS: ` ${ORG_A.toUpperCase()} , not-a-uuid,`,
    };
    expect(workbookImportAllowedFor(ORG_A, env)).toBe(true);
    expect(workbookImportAllowedFor(ORG_B, env)).toBe(false);
    expect([...workbookImportRollout(env).orgIds]).toEqual([ORG_A]);
  });

  it('enabled admits everyone; disabled and unknown values admit nobody', () => {
    expect(workbookImportAllowedFor(ORG_B, { RENTAL_SCHEDULE_IMPORT_MODE: 'enabled' })).toBe(true);
    const listed = { RENTAL_SCHEDULE_IMPORT_ORG_IDS: ORG_A, NODE_ENV: 'test' };
    expect(
      workbookImportAllowedFor(ORG_A, { ...listed, RENTAL_SCHEDULE_IMPORT_MODE: 'disabled' }),
    ).toBe(false);
    expect(workbookImportAllowedFor(ORG_A, { ...listed, RENTAL_SCHEDULE_IMPORT_MODE: 'on' })).toBe(
      false,
    );
  });
});
