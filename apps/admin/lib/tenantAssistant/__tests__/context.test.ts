import { describe, expect, it } from 'vitest';
import { readContext, resolveFollowUp } from '../context';
import { isVagueRepair, routeTenantIntent } from '../intents';
import { languageCommand, looksLikeZulu, replyLanguage, ZULU_REPLIES_REVIEWED } from '../i18n';

// Conversation follow-ups and language (2026-11-22). Pure functions: no database.

describe('resolveFollowUp', () => {
  const menu = { awaiting: 'menu_choice' as const };

  it('maps a number to the menu item when the menu was just shown', () => {
    expect(resolveFollowUp('1', menu)).toEqual({ kind: 'intent', intent: { kind: 'balance' } });
    expect(resolveFollowUp('4', menu)).toEqual({
      kind: 'intent',
      intent: { kind: 'maintenance_status' },
    });
    expect(resolveFollowUp('7', menu)).toEqual({
      kind: 'intent',
      intent: { kind: 'handover', reason: 'requested' },
    });
  });

  it('asks what needs fixing for menu item 3 and for a vague repair report', () => {
    expect(resolveFollowUp('3', menu)).toEqual({ kind: 'ask_repair_details' });
    expect(resolveFollowUp('I need a repair', {})).toEqual({ kind: 'ask_repair_details' });
  });

  it('treats the next message as the repair description when details were asked for', () => {
    expect(
      resolveFollowUp('the bedroom window latch', { awaiting: 'repair_details' }),
    ).toMatchObject({
      kind: 'intent',
      intent: { kind: 'maintenance_report', urgent: false },
    });
  });

  it('never lets a pending follow-up swallow an emergency or a request for a person', () => {
    const fire = resolveFollowUp('there is a fire in the kitchen', { awaiting: 'repair_details' });
    expect(fire).toMatchObject({
      kind: 'intent',
      intent: { kind: 'maintenance_report', urgent: true },
    });
    expect(resolveFollowUp('person', menu)).toEqual({
      kind: 'intent',
      intent: { kind: 'handover', reason: 'requested' },
    });
    expect(resolveFollowUp('I will see you in court', menu)).toMatchObject({
      kind: 'intent',
      intent: { kind: 'handover', reason: 'legal' },
    });
  });

  it('shows the menu again for a bare number with nothing pending (never guesses)', () => {
    expect(resolveFollowUp('2', {})).toEqual({ kind: 'intent', intent: { kind: 'menu' } });
  });

  it('leaves ordinary messages to the normal understanding step', () => {
    expect(resolveFollowUp('what is my balance', {})).toBeNull();
  });

  it('ignores expired or malformed context', () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(readContext({ context: { awaiting: 'menu_choice' }, context_expires_at: past })).toEqual(
      {},
    );
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(
      readContext({
        context: { awaiting: 'drop tables', lastTicketId: 7 },
        context_expires_at: future,
      }),
    ).toEqual({});
  });
});

describe('vague repair detection', () => {
  it('flags reports with nothing specific', () => {
    expect(isVagueRepair('repair')).toBe(true);
    expect(isVagueRepair('something is broken')).toBe(true);
    expect(isVagueRepair('the geyser is leaking')).toBe(false);
  });
});

describe('isiZulu understanding (draft keyword lists)', () => {
  it('routes common isiZulu requests to the same intents as English', () => {
    expect(routeTenantIntent('ngikweleta malini?')).toEqual({ kind: 'balance' });
    expect(routeTenantIntent('ngikhokhile izolo')).toEqual({ kind: 'payment_made' });
    expect(routeTenantIntent('ipayipi iyavuza ekhishini')).toMatchObject({
      kind: 'maintenance_report',
      urgent: false,
    });
    expect(routeTenantIntent('ngifuna isivumelwano sami')).toEqual({ kind: 'lease_info' });
  });

  it('puts emergencies, legal matters and requests for a person first in isiZulu too', () => {
    expect(routeTenantIntent('kunomlilo umlilo endlini')).toMatchObject({
      kind: 'maintenance_report',
      urgent: true,
    });
    expect(routeTenantIntent('ngizokubona enkantolo, ummeli wami')).toEqual({
      kind: 'handover',
      reason: 'legal',
    });
    expect(routeTenantIntent('ngifuna ukukhuluma nomuntu')).toEqual({
      kind: 'handover',
      reason: 'requested',
    });
  });

  it('detects isiZulu and language commands', () => {
    expect(looksLikeZulu('Sawubona, ngicela usizo')).toBe(true);
    expect(looksLikeZulu('hello there')).toBe(false);
    expect(languageCommand('isiZulu')).toBe('zu');
    expect(languageCommand('English please')).toBe('en');
    expect(languageCommand('what is my balance')).toBeNull();
  });

  it('keeps replies in English until the isiZulu catalogue has been reviewed', () => {
    expect(ZULU_REPLIES_REVIEWED).toBe(false);
    expect(replyLanguage('zu')).toBe('en');
    expect(replyLanguage('en')).toBe('en');
    expect(replyLanguage(null)).toBe('en');
  });
});
