#!/usr/bin/env node
// Organisation provisioning tool (dry-run by default). See docs/ORGANISATION_PROVISIONING.md.
//
//   node apps/admin/scripts/provisioning/provision-organisation.mjs --plan <file>            # dry-run
//   ... --plan <file> --apply --confirm <sha256>                                             # apply
//   ... --plan <file> --issue-activation-links --confirm <sha256> [--links-out <file>]       # links
//
// Environment (deliberately NOT the app's variable names, and no .env file is ever read):
//   PROVISIONING_SUPABASE_URL       target API; anything but localhost/127.0.0.1 is refused unless
//   PROVISIONING_SERVICE_ROLE_KEY   --production is passed AND PROVISIONING_PRODUCTION_CONFIRM
//   PROVISIONING_PRODUCTION_CONFIRM equals the plan file's SHA-256.

import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createClient } from '@supabase/supabase-js';
import { parsePlan, PlanError } from './lib/plan.mjs';
import {
  GuardError,
  assertConfirmHash,
  assertOutsideRepository,
  assertServiceRoleKey,
  assertLocalDemoKey,
  assertTargetAllowed,
  createGuardedClient,
  findRepositoryRoot,
} from './lib/guards.mjs';
import { createSupabaseStore } from './lib/store.mjs';
import { issueActivationLinks, provision } from './lib/engine.mjs';
import { formatChecklist, formatReport, hasBlockers, redact } from './lib/report.mjs';

export const EXIT = { OK: 0, ERROR: 1, INVALID: 2, BLOCKED: 3 };

const USAGE = `Usage:
  provision-organisation.mjs --plan <file>                                   dry-run (default)
  provision-organisation.mjs --plan <file> --apply --confirm <sha256>
  provision-organisation.mjs --plan <file> --issue-activation-links --confirm <sha256> [--links-out <file>]
Options: --audit-log <file>  --production  --json  --help`;

function defaultCreateStore(url, key, { allowInviteLinks, readOnly }) {
  const raw = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
  return createSupabaseStore(createGuardedClient(raw, { allowInviteLinks, readOnly }));
}

function timestamp(date) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * CLI entry point; dependencies are injectable so the guards can be tested without a database.
 * Returns the process exit code.
 */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  out = (text) => process.stdout.write(`${text}\n`),
  err = (text) => process.stderr.write(`${text}\n`),
  createStore = defaultCreateStore,
  now = () => new Date(),
  repositoryRoot = findRepositoryRoot(dirname(fileURLToPath(import.meta.url))),
} = {}) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        plan: { type: 'string' },
        apply: { type: 'boolean', default: false },
        'issue-activation-links': { type: 'boolean', default: false },
        confirm: { type: 'string' },
        production: { type: 'boolean', default: false },
        'audit-log': { type: 'string' },
        'links-out': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    err(`${e.message}\n${USAGE}`);
    return EXIT.INVALID;
  }
  if (args.help) {
    out(USAGE);
    return EXIT.OK;
  }
  if (!args.plan) {
    err(`--plan is required\n${USAGE}`);
    return EXIT.INVALID;
  }
  if (args.apply && args['issue-activation-links']) {
    err('--apply and --issue-activation-links are separate steps; run them one at a time');
    return EXIT.INVALID;
  }
  if (args['links-out'] && !args['issue-activation-links']) {
    err('--links-out only applies to --issue-activation-links');
    return EXIT.INVALID;
  }
  const mode = args.apply
    ? 'apply'
    : args['issue-activation-links']
      ? 'issue-activation-links'
      : 'dry-run';
  const mutating = mode !== 'dry-run';

  // 1. Plan: read once, hash exactly those bytes, validate.
  const planPath = resolve(args.plan);
  let parsed;
  try {
    parsed = parsePlan(readFileSync(planPath));
  } catch (e) {
    if (e instanceof PlanError) {
      err(e.message);
      for (const issue of e.issues) err(`  - ${issue}`);
      return EXIT.INVALID;
    }
    err(`cannot read plan: ${e.message}`);
    return EXIT.INVALID;
  }
  const { plan, planSha256, pendingPaths } = parsed;

  try {
    // 2. Guards, all before any network call.
    if (mutating) assertConfirmHash(args.confirm, planSha256);
    const supabaseUrl = env.PROVISIONING_SUPABASE_URL;
    const consultDatabase = mutating || Boolean(supabaseUrl);
    let target = null;
    if (consultDatabase) {
      target = assertTargetAllowed({
        supabaseUrl,
        production: args.production,
        productionConfirm: env.PROVISIONING_PRODUCTION_CONFIRM,
        planSha256,
      });
      assertServiceRoleKey(env.PROVISIONING_SERVICE_ROLE_KEY);
      if (target.local) assertLocalDemoKey(env.PROVISIONING_SERVICE_ROLE_KEY);
    } else if (args.production) {
      throw new GuardError('--production needs PROVISIONING_SUPABASE_URL');
    }

    const planDir = dirname(planPath);
    const auditPath = resolve(
      args['audit-log'] ?? join(planDir, 'audit', `${plan.provisioningKey}.audit.jsonl`),
    );
    let linksPath = null;
    if (mutating) assertOutsideRepository(auditPath, repositoryRoot);
    if (mode === 'issue-activation-links') {
      linksPath = resolve(
        args['links-out'] ??
          join(planDir, 'activation-links', `${plan.provisioningKey}-${timestamp(now())}.json`),
      );
      assertOutsideRepository(linksPath, repositoryRoot);
      if (existsSync(linksPath)) throw new GuardError(`refusing to overwrite ${linksPath}`);
    }

    // 3. Validation-only dry-run (no database configured).
    if (!consultDatabase) {
      const report = formatReport({
        mode: 'dry-run (validation only)',
        target: null,
        planSha256,
        provisioningKey: plan.provisioningKey,
        result: null,
        pendingPaths,
        extra: ['', 'Plan is valid. Set PROVISIONING_SUPABASE_URL to compare it with a database.'],
      });
      out(args.json ? JSON.stringify({ mode, planSha256, pendingPaths }, null, 2) : report);
      return pendingPaths.length > 0 ? EXIT.BLOCKED : EXIT.OK;
    }

    const store = createStore(supabaseUrl, env.PROVISIONING_SERVICE_ROLE_KEY, {
      allowInviteLinks: mode === 'issue-activation-links',
      readOnly: mode === 'dry-run',
    });
    const targetLabel = `${target.host}${target.local ? ' (local)' : ' (PRODUCTION)'}`;

    // 4. Run.
    let result;
    let linkCount = 0;
    if (mode === 'issue-activation-links') {
      result = await issueActivationLinks({ plan, store, now });
      linkCount = result.links.length;
      if (linkCount > 0) {
        mkdirSync(dirname(linksPath), { recursive: true });
        const payload = {
          warning:
            'CONFIDENTIAL: one-time activation links. Deliver each one personally; delete this file afterwards.',
          generatedAt: now().toISOString(),
          planSha256,
          organisationId: result.orgId,
          appUrl: plan.activation.appUrl,
          links: result.links,
        };
        writeFileSync(linksPath, `${JSON.stringify(payload, null, 2)}\n`, {
          flag: 'wx',
          mode: 0o600,
        });
      }
    } else {
      result = await provision({ plan, planSha256, store, mode, now });
    }

    // 5. Audit log (no secrets: step summaries only, never emails or links).
    if (mutating) {
      mkdirSync(dirname(auditPath), { recursive: true });
      const entry = {
        at: now().toISOString(),
        mode,
        target: targetLabel,
        provisioningKey: plan.provisioningKey,
        planSha256,
        organisationId: result.orgId ?? null,
        steps: result.steps.map(({ id, status, detail, pending, changes, warnings }) => ({
          id,
          status,
          detail,
          pending,
          changes,
          warnings,
        })),
        ...(mode === 'issue-activation-links'
          ? { linksIssued: linkCount, linksFile: linkCount > 0 ? linksPath : null }
          : {}),
      };
      appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    }

    // 6. Report.
    const extra = [];
    if (mode === 'issue-activation-links') {
      extra.push(
        '',
        `Activation links issued: ${linkCount}${linkCount > 0 ? ` (written to ${linksPath})` : ''}`,
      );
      extra.push(
        "Links expire per the project's email OTP expiry; issue them just before delivery.",
      );
    }
    if (mutating) extra.push(`Audit log: ${auditPath}`);
    if (mode === 'dry-run') {
      extra.push('', 'Nothing was changed. To apply exactly this plan:');
      extra.push(`  --plan "${planPath}" --apply --confirm ${planSha256}`);
    }
    if (args.json) {
      out(
        JSON.stringify(
          {
            mode,
            target: targetLabel,
            planSha256,
            pendingPaths,
            ...result,
            links: undefined,
            linksIssued: linkCount,
          },
          null,
          2,
        ),
      );
    } else {
      out(
        formatReport({
          mode,
          target: targetLabel,
          planSha256,
          provisioningKey: plan.provisioningKey,
          result,
          pendingPaths,
          extra,
        }),
      );
      if (mode !== 'issue-activation-links') out(formatChecklist(result.orgId));
    }
    return hasBlockers(result.steps) ? EXIT.BLOCKED : EXIT.OK;
  } catch (e) {
    if (e instanceof GuardError) {
      err(`REFUSED: ${redact(e.message)}`);
      return EXIT.ERROR;
    }
    err(`FAILED: ${redact(e.message)}`);
    return EXIT.ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
