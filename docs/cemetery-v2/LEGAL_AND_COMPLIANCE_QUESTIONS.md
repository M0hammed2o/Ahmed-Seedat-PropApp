# Cemetery V2: legal and compliance questions

**Status.** This is background research as at 2026-11-01, prepared by the software team. **It is not legal advice.** The
client's South African attorney must confirm every point before any certificate, contract wording, message or
automated rule goes live.

**Labels used:**

| Label       | Meaning                                       |
| ----------- | --------------------------------------------- |
| **[S]**     | Statute or national regulation                |
| **[M]**     | Municipal or provincial rule (varies by area) |
| **[Q]**     | Open question for the attorney                |
| _Verified_  | The primary text was read                     |
| _Secondary_ | Only commentary was seen                      |
| _Derived_   | Our own reading                               |

The client's municipality and province are **unknown**, so municipal examples come from several metros.

---

## 1. Terms we must keep distinct

| Term                                                           | What it is                                                                                                  | Who issues it                                                                             | Legal basis                                                                                                                                                          | Proplyst use                                                                                        |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **Registered land title (title deed)**                         | Ownership of land registered in the Deeds Office                                                            | Registrar of Deeds                                                                        | Deeds Registries Act 47 of 1937. Personal rights are not registrable (s63(1), _Likely_)                                                                              | **Never issued or implied by Proplyst.** A grave buyer does not normally receive land ownership     |
| **Burial right / right of interment / exclusive right of use** | A personal, contractual (or by-law) right to bury one or more people in a specific grave                    | The cemetery operator                                                                     | Contract and local by-laws. Johannesburg 2026 s4(3), Ekurhuleni 2026 s28(4) and Drakenstein s10(4) say outright that the right is not ownership of land (_Verified_) | The core product. Our existing sale page already says "Ownership of the land is not transferred"    |
| **Reservation / provisional certificate**                      | Private evidence that a grave has been reserved or that rights have been granted, often before full payment | The cemetery operator                                                                     | Contract. Drakenstein s9(4) mentions issuing a reservation certificate (_Verified_)                                                                                  | **Stage A document.** Name and wording to be approved by the attorney                               |
| **Final rights certificate / burial (interment) certificate**  | Private record that rights are fully granted, or that an interment took place in a grave                    | The cemetery operator                                                                     | Contract; the burial register duty under BDRA s21                                                                                                                    | **Stage B document.** Must not look like a state document                                           |
| **Burial order**                                               | State authorisation for a burial                                                                            | Department of Home Affairs (DHA) or an authorised person (police, designated undertakers) | Births and Deaths Registration Act 51 of 1992 s20(1): "No burial shall take place unless … a prescribed burial order" (_Verified_)                                   | **Proplyst never issues it.** Proplyst records that it was produced (BDRA s20(2)) and stores a scan |
| **Death certificate**                                          | Proof that a death was registered                                                                           | DHA                                                                                       | BDRA s22 (_Verified_)                                                                                                                                                | Uploaded and verified, never issued                                                                 |

**Product rule until the attorney decides:**

- Proplyst's `land_sale` tenure option (migration 184) should be **hidden** for this client.
- The `title_deed` document type in `cemetery_site_documents` should not be offered.
- Certificate templates must state that no land ownership passes.

## 2. Findings that shape the design

1. **Burial register duties.**
   - **[S]** The family must hand the burial order to whoever controls the cemetery (BDRA s20(2)), and that person
     must keep a **burial register** (s21).
   - **[S]** Burials must be registered with the municipality (R363 reg 15(3)).
   - **[M]** eThekwini requires a monthly return by the 7th.
   - _Design:_ the booking must not be completed without the burial order recorded. The burial register report is
     already part of the module (`/cemetery/burials`); add a municipal-return export.
2. **No national deadline for burial** **[S]**, but municipal notice periods vary **[M]**.
   - _Johannesburg:_ 3 working days, with a religious exception allowing the application on the next working day.
   - _Ekurhuleni:_ weekend burials booked by Thursday 12:00; Muslim and Jewish same-day burials may file
     afterwards; no burials on Good Friday, Christmas Day, Boxing Day or New Year's Day.
   - _Design:_ notice periods, closures and the urgent-burial path are **configuration**, not code.
3. **Pending:** a DHA draft White Paper (12 Dec 2025) may require electronic death registration before burial,
   reportedly treating burial without registration as "concealment of death". The Muslim Judicial Council and Hindu
   groups objected; the current status is unknown. **[Q]** This could affect urgent burials.
4. **Exhumation is tightly controlled.**
   - **[S]** R363 reg 26–27: authorisation plus a permit; a closed list of purposes; police present.
   - **[S]** Graves older than 60 years may need a SAHRA permit under the National Heritage Resources Act s36(3).
   - _Derived:_ reuse or resale is not a permitted purpose. This supports the hard rule **"never resell an occupied
     grave"**: only further burials in the same grave, within depth and interval rules.
5. **Multiple interments [M]:**
   - Johannesburg: 2 burials, a third only with permission and deepening; at least 1 year between the first and
     second, and 15 years between the second and third.
   - Cape Town: 300 mm of soil between coffins; a "reduction" burial at least 10 years after the last.
   - _Design:_ `max_interments`, a minimum interval between interments and depth notes are configured per grave type.
6. **Transfers and lapse vary widely [M]:**

   | Municipality               | Rule                                                    |
   | -------------------------- | ------------------------------------------------------- |
   | Cape Town                  | Not transferable except to next of kin                  |
   | Johannesburg and eThekwini | Transfer valid only once registered or approved         |
   | Ekurhuleni                 | Reserved graves may not be transferred                  |
   | Johannesburg               | Reservations must be re-confirmed every 10 years        |
   | Drakenstein                | Re-confirm every 20 years                               |
   | eThekwini                  | A 10-year renewable right, and lapsed graves are reused |

   _Design:_ transfers always need approval and registration in the system. Lapse is **never automatic**; at most
   the system flags rights for review.

7. **Private cemeteries are regulated but not uniformly [S]/[M].**
   - **[S]** NEMA environmental authorisation; survey and local-government approval (R363 reg 15(1)).
   - **[M]** Some by-laws require registers of grave sales and transfers (eThekwini s7(f)).
8. **Hosting is offshore.** Supabase has no African region (supabase.com/docs/guides/platform/regions, _Verified_),
   so POPIA s72 (cross-border transfer) applies. **[Q]**

## 3. Consumer Protection Act and National Credit Act

- **Advance reservations, CPA s17 [S]:**
  - The consumer may cancel. A reasonable deposit and a _reasonable_ cancellation charge are allowed (s17(4)
    factors).
  - **s17(5): no charge if the booking cannot be honoured because of the death or hospitalisation of the person it
    was for.**
  - **[Q]** Is a pre-need grave purchase a s17 "advance reservation", or a completed sale of a right?
- **Fixed-term agreements, CPA s14 + reg 5 [S]:**
  - The consumer may cancel on 20 business days' notice, with a reasonable penalty.
  - An expiry notice is due 40–80 business days before the end; the agreement then continues month-to-month.
  - The term is capped at 24 months unless the consumer expressly agrees **and** gets a demonstrable financial
    benefit.
  - **[Q]** Are maintenance-fee agreements fixed-term agreements, and can a holder cancel maintenance but keep the
    right?
- **Direct-marketing cooling-off, CPA s16:** 5 business days. **Other relevant sections:** s11 (blocking), s22
  (plain language), s48 and s51 (unfair and prohibited terms).
- **National Credit Act [S]:**
  - A deferred payment **plus** any interest, fee or charge is a credit agreement (s8(4)(f)).
  - A late fee can create "incidental credit" (s5(2)).
  - _Likely:_ an interest-free, fee-free instalment plan where rights are granted only on full payment is probably
    outside the NCA (possibly a CPA s62 lay-by).
  - _Likely:_ a plan with interest or admin fees probably requires registration with the National Credit Regulator.
  - **[Q]**
  - _Design:_ Phase 1 instalment plans support **no interest and no fees** unless the attorney confirms otherwise.
    Late fees are off by default.

## 4. POPIA (Act 4 of 2013)

| Topic                                                               | Background                                                                                                                                                                                                             | Design default until confirmed                                                                                            |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Deceased persons                                                    | POPIA protects "identifiable, **living**" people (s1, _Derived_). PAIA s63 still protects information about a deceased person in access requests; next of kin may get access (s63(2)(e), _Verified_)                   | Treat deceased records as confidential. No public display without the cemetery's switch **and** a per-burial consent flag |
| Living people (holders, informants, next of kin, funeral directors) | Fully protected                                                                                                                                                                                                        | Minimise fields; ID numbers in a separate, encrypted, narrowly readable table (DATABASE_CHANGES §1.3)                     |
| Religion (special personal information, s26–28)                     | Allocating a living buyer to a Muslim or Jewish section may reveal religion                                                                                                                                            | Do not store religion as a field. Store the section only. **[Q]** whether section allocation needs consent                |
| Electronic direct marketing (s69)                                   | Non-customers: opt-in (approach once, prescribed form). Existing customers: similar products, opt-out offered at collection **and in every message**. Every message identifies the sender and gives an opt-out address | Consent table per channel and purpose; opt-out in every marketing message; marketing off by default                       |
| Retention (s14), security (s19), breach (s22)                       | —                                                                                                                                                                                                                      | A retention schedule per document type, set by the client's Information Officer; files deleted on expiry, tombstone kept  |
| Operator agreement (s21)                                            | Proplyst processes on the client's behalf                                                                                                                                                                              | A **written operator agreement** with breach-notification terms is needed before go-live                                  |
| Cross-border transfer (s72)                                         | Supabase is hosted outside SA                                                                                                                                                                                          | **[Q]** Which s72(1) basis applies                                                                                        |

## 5. SMS and WhatsApp marketing rules

- **Contact times.** **[S]** CPA s12(2) notice, GN R293 of 2011, _Verified_. No direct marketing "to a consumer at
  home" on:
  - Sundays and public holidays;
  - Saturdays before 09:00 or after 13:00;
  - any other day between 20:00 and 08:00.

  The marketer must prove the time of dispatch. **[Q]** Whether "at home" covers mobile SMS and WhatsApp. _Design:_
  enforce the windows for **all** marketing on all channels.

- **CPA Amendment Regulations 2026.** **[S]** Published 15 April 2026; text seen only in commentary, _Secondary_:
  - **compulsory registration** of direct marketers on the National Consumer Commission's opt-out registry;
  - monthly list cleaning against the registry;
  - the marketer's identity and contact details in each message.
  - Fees (ENS via Legal500): R2,574 to register, R1,930.50 a year to renew, R0.12 per entry checked.
  - POPIA consent is still required (Information Regulator, 21 Apr 2026, _Verified_).
- **WASPA Code v17.15** binds the client through its SMS aggregator:
  - STOP, END, CANCEL, UNSUBSCRIBE and QUIT, in any capitalisation;
  - opt-out confirmation (16.14) and source-of-number disclosure (16.13);
  - the same contact windows (16.8);
  - contract-necessary messages are exempt from opt-out (17.2–17.3).
- **ECTA s45 has been repealed.** POPIA s69 now governs.
- **[Q]** Transactional messages (fee reminders, burial confirmations) are probably not marketing, but adding an
  upsell probably turns them into marketing (_Likely_). _Design:_ separate template purposes, and marketing content
  is blocked in transactional templates by review.

## 6. Electronic certificates (ECTA 25 of 2002)

- A data message satisfies "writing" if accessible later (s12). Integrity determines an electronic "original" (s14).
  Data messages are admissible, and business records are rebuttable proof (s15).
- **Signatures (s13):**
  - Where a **law** requires a signature, only an **advanced electronic signature** will do.
  - Where only the parties require one, any reliable method works.
  - **[Q]** Does any law require a signature on these certificates?
- **Exclusions:** ECTA Schedule 2 excludes agreements to alienate immovable property, long leases and wills. **[Q]**
  Confirm that burial rights fall outside these.
- **QR codes:** no statute addresses QR verification. It goes to evidential weight (_Derived_). _Design:_
  - an immutable PDF with a stored SHA-256 hash;
  - a public verification page showing only certificate status;
  - versioned re-issue (old versions shown as "superseded").

## 7. Debit orders

- **AEDO and NAEDO** (the old early-debit schemes) ended on 31 October 2021. DebiCheck and EFT continue (PASA,
  _Verified_).
- **Disputes from 13 April 2026:** 60 calendar days across EFT, DebiCheck and Registered Mandates. DebiCheck reversals
  are "neither automatic nor guaranteed" (PASA debit-order FAQ v3, _Verified_).
- **[Q]** Mandate wording, and whether the client or a provider must register as a third-party payment provider
  (TPPP).

## 8. Drones and footage

- **[S]** SACAA Part 101: operator certificate (UASOC, formerly ROC), remote pilot licence, aircraft registration and
  letter of approval; an Air Service Licence for commercial work (caa.co.za, _Verified_).
- **[S]** Reg 101.05.13 (amended 17 Mar 2023): no flight directly over people, or within **50 m laterally** of any
  person, unless a UASOC holder has the Director's approval (_Verified_). Graveside mourners are inside 50 m.
- **POPIA:** footage of identifiable mourners is personal information. The organising family's consent is not every
  mourner's consent.
- _Design:_
  - footage private by default;
  - consent recorded per upload;
  - a certified operator's UASOC reference stored with each video;
  - an opt-out honoured.

## 9. Religious scheduling context (for the burial calendar)

- **Islamic:** prompt burial is preferred, with no fixed timeframe in the texts. The body faces the Qibla, and
  cremation is prohibited (ICRC 2017). Cape Town lays out Muslim sections facing the Qibla and pre-prepares graves.
- **Jewish:** burial within 24 hours is the norm; none on Shabbat or the first day of major festivals.
- **Christian and African traditional:** Saturday is the dominant funeral day.
- _Implication:_ a Wednesday/Friday/Saturday/Sunday-only rule may conflict with urgent burials after a death on a
  Monday, Tuesday or Thursday. **The urgent-burial path is essential**, not an edge case.

---

## 10. Questions for the client's attorney (before go-live)

1. Which municipality and province is the cemetery in? Is it registered or approved under the local by-law or
   provincial Act, and is the R363 reg 15(1) environmental authorisation in place?
2. What exactly does a buyer acquire (a personal right, licence, lease or other), for how long (perpetual or fixed
   term), and can it pass to heirs?
3. Is a pre-need purchase a CPA s17 advance reservation or a completed sale of a right? What cancellation charge is
   reasonable, and how does s17(5) (death or hospitalisation) apply?
4. Can the client set a surrender refund schedule and transfer or resale fees without breaching CPA s48/s51? Must
   transfers be approved and registered by the client?
5. Can unused rights expire or be forfeited, for example for unpaid maintenance or an untraceable holder? What notice
   is required?
6. Are maintenance-fee agreements CPA s14 fixed-term agreements? Can a holder cancel maintenance but keep the right?
   Is a term over 24 months defensible?
7. Do instalment plans (interest, admin fees, late fees) trigger NCA registration or incidental-credit rules, or CPA
   s62 lay-by rules?
8. Must certificates carry an advanced electronic signature? Is a QR-verified PDF sufficient? Does any ECTA Schedule
   2 exclusion apply?
9. What names and wording keep the private certificates clearly distinct from the DHA burial order and from land
   title?
10. Must the original burial order be sighted before every burial (BDRA s20(2))? What must the s21 burial register
    and the municipal returns contain?
11. How should urgent religious burials be handled when a burial order cannot be obtained in time, including if the
    December 2025 White Paper proposal is enacted?
12. What lawful basis and retention periods apply to ID numbers and death certificates (of deceased and living
    people)? How should PAIA s63 access requests from relatives be handled?
13. May public search pages show the deceased's name, dates and grave location? Must reserved graves and holders be
    hidden? Should next of kin have an opt-out?
14. Is allocating graves to religious sections processing special personal information, and is consent needed?
15. Is offshore hosting a s72 transfer, and which basis applies (adequate law, contract, or consent)?
16. What must the client–Proplyst operator agreement (POPIA s21) contain, including breach notification and
    sub-processors (SMS, WhatsApp, payment and video providers)?
17. Which messages are transactional and which are marketing? Must the client register on the NCC opt-out registry,
    clean its lists monthly and use the prescribed consent form? Do WASPA rules bind it through the aggregator?
18. Do the CPA contact-time limits apply to SMS and WhatsApp sent to mobiles? Should all marketing be restricted to
    the permitted windows?
19. Which debit-order product (EFT, DebiCheck or Registered Mandate), what mandate wording, and what process for
    60-day disputes?
20. Drone filming: what UASOC approval, mourner consent and notice, children's footage rules, retention and sharing
    controls are needed, and can families opt out?
21. Are the Wed/Fri/Sat/Sun burial days consistent with any condition of the cemetery's approval? Could refusing an
    urgent religious burial raise equality or unfair-discrimination concerns?
22. Which depth, container (coffin or shroud) and second/third-burial rules apply: R363's 1.8 m depth and 1 m soil
    cover, or the local by-law?
23. Does NHRA s36 apply to graves older than 60 years in a private cemetery? Which exhumation ordinance applies in
    this province?

## 11. Gaps in this research

- **Seen only in commentary:**
  - the 2026 CPA amendment regulation text;
  - the Information Regulator's direct-marketing guidance note (December 2024);
  - the KZN Act;
  - provincial exhumation ordinances.
- **Not reviewed:** the Tshwane by-law.
- **Ekurhuleni 2026:** the by-law is marked "Draft".
- **Unconfirmed:**
  - DHA form numbers (DHA-1663, DHA-14);
  - PASA mandate content rules;
  - whether v17.15 is the current WASPA Code.
- **Readings that may not survive legal review** (marked _Derived_ or _Likely_): POPIA's exclusion of the deceased,
  and the CPA/NCA characterisations.
