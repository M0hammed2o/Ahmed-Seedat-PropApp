# Cemetery V2: questions for the client

**Purpose.** These are the answers we need from the cemetery before development starts. They are written in plain
language so they can be sent to the client as they are. Internal notes for the Proplyst team are in _italics_.

**Answering.** Please answer what you can. "We don't know yet" is a useful answer: it tells us where to build
flexibility in. Where a question needs your attorney, it is marked **[legal]**.

---

## A. Your cemetery and how it is run

1. How many cemeteries or sites do you operate, and roughly how many graves does each have, in total, sold and
   still available?
2. How are your graves organised: sections, blocks, rows, numbers? Could you send an existing plan, map or
   spreadsheet of grave numbers?
3. What kinds of graves do you sell? For example single, double-depth, family plots, child graves, cremation niches or
   memorial walls. How many burials does each type allow?
4. Are any graves reserved for particular communities, religions or families? Are there rules about which section a
   person may be buried in?
5. Do your graves face a particular direction, for example towards the Qibla, and does that affect how sections are
   laid out?
6. Which staff will use the system, and what does each person do? For example office or sales, finance, burial
   coordinator, grounds staff, management. Who should approve sensitive actions such as refunds, transfers and
   cancellations?
7. Do you keep records today in another system or in spreadsheets? We will need to import the existing graves,
   rights holders, sales, payments and burials. _Internal: a migration and import tool is a separate work item._

## B. Burial scheduling

8. You mentioned burials on **Wednesday, Friday, Saturday and Sunday**. Is that the same every week? Do the days or
   times change, for example in winter, during Ramadan, or on public holidays?
9. What are the burial **time slots** on each day: start times, how long a burial takes, and how much time is needed
   between burials?
10. How many burials can take place **at the same time**, in total and per section?
11. How do you handle **urgent burials** that cannot wait for the next operating day, for example religious
    requirements to bury within 24 hours? Who approves an urgent burial, and how quickly must you respond?
12. Who usually books the burial: the family, a funeral director, or a mosque, church or burial society? Who should
    receive confirmations and changes?
13. Which documents must you have **before** you confirm a burial: burial order, death certificate, ID of the
    deceased, ID of the rights holder, other? Who checks them?
14. What preparation is needed for each burial, and how far in advance: digging, equipment, tents or chairs, staff
    on duty? Should the system track staff and equipment, or only the schedule?
15. What happens when a burial is postponed or cancelled? Are there fees?
16. Would a printed **daily burial schedule** help your staff, and what should be on it?

## C. Grave purchases, rights and certificates

17. **[legal]** What exactly does a customer receive when they buy a grave today? Do you grant a right to be buried
    (a burial right, or right of interment), or do you sell land? Please share your current purchase agreement or
    terms and conditions.
18. **[legal]** Is your cemetery private, municipal, or run by a religious or community body? Which by-laws, ordinances
    or rules apply to it?
19. Do burial rights last forever, or for a fixed period? Can they be renewed?
20. What document do you give the buyer today, and what document do you give after a burial? Please send examples.
    What would you like these documents to be called?
21. Which details must appear on each certificate: purchaser, rights holder, grave number, price, payment status,
    conditions, signatures, your registration details?
22. Who may sign or issue certificates on your behalf? Do you need a physical signature, or is an electronically
    issued certificate with a verification QR code acceptable? **[legal]**
23. Can one grave have more than one rights holder, for example joint or family rights? Who decides who is buried
    there?

## D. Cancellations, transfers and resale

24. **[legal]** What is your policy when a buyer cancels? How much is refunded? Is there a cancellation fee? Does it
    depend on how much has been paid or how long ago they bought?
25. **[legal]** Can a rights holder **transfer** their grave to another person, for example a family member, or sell it?
    Must you approve the transfer, and is there a transfer fee?
26. **[legal]** Can unused burial rights **expire**? After how long, and what notice must you give before a grave can be
    made available again?
27. What should happen when a rights holder dies before using their grave?
28. Has a grave ever been resold or re-used? Please describe how it was done. _Internal: the system will never allow
    an occupied grave to be resold._

## E. Payments, instalments and maintenance fees

29. How do customers pay today: cash, card, EFT, debit order? How many buy on **instalments**, and over how long? Do
    you charge interest or fees on instalments? **[legal]**, because of possible National Credit Act registration.
30. Do you already have a **merchant account** with a payment provider, for example Payfast, Netcash or Peach, or a
    debit-order bureau? Which bank do you use for collections? _Internal: the preferred model is the client's own
    merchant account, with Proplyst never holding funds._
31. **Maintenance fees:**
    - how much do you charge;
    - is it per grave or per customer;
    - does it differ by section or grave type;
    - is it charged monthly or yearly;
    - when does it start (purchase date, first burial, a fixed date?).
32. How and when do maintenance fees **increase** each year?
33. What happens when a customer doesn't pay: reminders, arrears letters, suspension of services, refusal of a
    burial? **[legal]**
34. Do you give **discounts, waivers or exemptions**, for example pensioners, hardship cases or prepaid annual fees?
    Who approves them?
35. Roughly how many customers would pay maintenance fees monthly? How many would pay by debit order, card or cash?
36. Do you need VAT on your invoices? What is your VAT number, if registered?

## F. Communication with customers

37. Roughly how many of your customers have **only a basic phone**, with no smartphone or WhatsApp?
38. Which messages would you like to send:
    - booking confirmations;
    - payment reminders;
    - receipts;
    - maintenance invoices;
    - arrears notices;
    - burial changes;
    - announcements;
    - promotions?
39. Do you already use an SMS service or a WhatsApp Business number? Would you like messages to come from **your own
    number or name**?
40. Do customers sometimes **reply** to messages? Do you need to receive replies in the system (two-way SMS), or is
    one-way enough?
41. Do you have customers' **consent** to send them messages, especially marketing? How was it recorded?
    **[legal]**, under POPIA and the Consumer Protection Act.
42. In which languages should messages be sent?
43. Roughly how many messages a month do you expect to send?

## G. Grave location and maps

44. Do you have a surveyed plan, CAD drawing, aerial photo or drone map of the cemetery? Is it georeferenced, with
    coordinates?
45. Would you be willing to commission a **drone survey** with ground control points, to place each grave accurately?
    _Internal: phone GPS is about 5 m accurate, which is not enough to identify a single grave._
46. Should **members of the public** be able to search for a grave by the deceased's name and see its location without
    logging in? Or only family members with a private link? Should families be able to ask for a grave to be
    hidden? **[legal]**, under POPIA.
47. Where is the entrance? Are there internal paths or roads you would want shown?

## H. Website and online sales

48. What is your website address? What platform is it built on (for example WordPress, Wix, Squarespace or custom)?
    Who maintains it?
49. Which graves would you like to sell online: all available graves, or only some sections or types? Should prices
    shown online be the same as in the office?
50. Should an online buyer pay a **deposit** or the full price? How long should a grave be held while they pay, for
    example 15 or 30 minutes?
51. Should online sales need your **approval** before they are confirmed?
52. Would you prefer a booking page hosted by Proplyst that your website links to (fastest), or an integration built
    into your own website by your developer?

## I. WhatsApp sales

53. Would you like customers to browse and reserve graves **on WhatsApp**? Should a staff member always take over
    before payment, or can it be fully automated?
54. Do you have a WhatsApp Business account and a dedicated number for it?

## J. Promotions and feedback

55. Which promotions do you run or plan? For example "buy now and get three months' maintenance free", pensioner
    discounts, referral rewards. Who approves them?
56. Would you like to ask families for **feedback** after a burial? How long after, and through which channel? Who
    should receive complaints?

## K. Drone videos and media

57. What footage would you share with families: the burial itself, the grave location, the cemetery? Who films it? Is
    the drone operator **SACAA-certified** (operator certificate and pilot licence)? **[legal]**
58. How do you get consent from families and mourners to film and share footage? **[legal]**
59. Who should be able to watch a video, and for how long? Should families be able to download it?
60. How long should videos be kept?

## L. Commercial, legal and project

61. Who is your attorney or legal adviser for cemetery and consumer matters? They will need to review the
    certificates, terms and message wording before go-live. **[legal]**
62. Who will be the main contact for testing and approving each phase?
63. Is there a date you need the first features live by? Which feature matters most to you if we deliver in stages?
64. Who in your organisation will be the **POPIA Information Officer**?
65. Do you have a budget range in mind for set-up and for monthly costs?
66. **[legal]** In which municipality and province is the cemetery? Does it hold the registration or approval
    and the environmental authorisation required for a cemetery? Who is named on them?
67. Do you keep a **burial register** today, and do you submit burial returns to the municipality? How often, and in
    what format? _Internal: BDRA s21 and R363 reg 15(3); an export can be generated._
68. Do any of your burial days or times come from conditions in your approval, by-laws or agreements with religious
    bodies?
