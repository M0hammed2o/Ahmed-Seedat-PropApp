import { describe, expect, it } from 'vitest';
import { previewImport } from '@/lib/cemetery/recordImport';

describe('previewImport', () => {
  it('requires the header row columns', () => {
    const p = previewImport('graves', 'section,number\nA,1');
    expect(p.rows).toEqual([]);
    expect(p.errors[0]!.message).toMatch(/Missing column/);
  });

  it('parses graves and reports bad and duplicate rows with their line numbers', () => {
    const csv =
      'Section Code,Site Number,Site Type,List Price,Unavailable\nA,1,single,"4,500.00",\nA,1,single,,\nB,0,,,\nB,2,vault,,\nB,3,double,,yes';
    const p = previewImport('graves', csv);
    expect(p.rows).toEqual([
      {
        section_code: 'A',
        section_name: null,
        site_number: 1,
        site_type: 'single',
        list_price: 4500,
        unavailable: false,
      },
      {
        section_code: 'B',
        section_name: null,
        site_number: 3,
        site_type: 'double',
        list_price: null,
        unavailable: true,
      },
    ]);
    expect(p.errors.map((e) => e.line)).toEqual([3, 4, 5]);
  });

  it('parses holders, normalising South African numbers and flagging bad ones', () => {
    const p = previewImport(
      'holders',
      'full_name,phone,email\nSipho Khumalo,082 000 0001,\nNo Phone,12345,\n,0820000002,\nBad Mail,,not-an-email',
    );
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toMatchObject({ full_name: 'Sipho Khumalo', phone_e164: '+27820000001' });
    expect(p.rows[1]).toMatchObject({ full_name: 'No Phone', phone_e164: null });
    expect(p.errors.map((e) => e.line)).toEqual([3, 4, 5]);
  });

  it('parses historical sales and refuses impossible amounts', () => {
    const p = previewImport(
      'sales',
      'site_reference;holder_name;price;sale_date;amount_paid\na-001;Sipho Khumalo;4500;01/03/2019;4500\nA-002;X;1000;2020-01-01;1500\nA-003;Y;0;2020-01-01;\nA-001;Z;100;2020-01-01;',
    );
    expect(p.rows).toEqual([
      {
        site_reference: 'A-001',
        holder_name: 'Sipho Khumalo',
        holder_phone_e164: null,
        price: 4500,
        sale_date: '2019-03-01',
        amount_paid: 4500,
      },
    ]);
    expect(p.errors).toHaveLength(3);
  });
});
