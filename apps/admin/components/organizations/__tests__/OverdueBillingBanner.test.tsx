// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { OverdueBillingBanner } from '../OverdueBillingBanner';

afterEach(() => {
  cleanup();
});

describe('OverdueBillingBanner', () => {
  it('shows the grace-period warning and an update-payment-method link for a principal', () => {
    render(<OverdueBillingBanner canManageBilling />);
    expect(screen.getByText(/7-day grace period/i)).toBeTruthy();
    const link = screen.getByRole('link', { name: /update payment method/i });
    expect(link.getAttribute('href')).toBe('/organization/billing');
  });

  it('shows the warning without an action link for a non-billing-principal viewer', () => {
    render(<OverdueBillingBanner canManageBilling={false} />);
    expect(screen.getByText(/7-day grace period/i)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /update payment method/i })).toBeNull();
  });
});

describe('OverdueBillingBanner for an ended offline arrangement (TD-112)', () => {
  it('names the end date and grace period, offers contact, and never mentions a failed card payment', () => {
    render(
      <OverdueBillingBanner
        canManageBilling
        offlineArrangement={{ endsOn: '2027-01-31', graceUntil: '2027-02-07' }}
      />,
    );
    expect(screen.getByText(/arrangement ended on 2027-01-31/i)).toBeTruthy();
    expect(screen.getByText(/until 2027-02-07/i)).toBeTruthy();
    expect(screen.queryByText(/didn.t go through/i)).toBeNull();
    expect(screen.queryByRole('link', { name: /update payment method/i })).toBeNull();
    const contact = screen.getByRole('link', { name: /contact proplyst/i });
    expect(contact.getAttribute('href')).toMatch(/^mailto:/);
  });
});
