# Assistant AI safety review

This review covers the cemetery client WhatsApp/SMS assistant (migrations 206, 208, 212 and 213, and
`apps/admin/lib/cemetery/messaging/*`) as of 2026-11-18.

**Scope:** prompt injection, misleading customer input, unapproved disclosure, and sensitive requests.

**Premise:** structured outputs are treated as a convenience, not a security boundary. The security comes from what
the model _cannot do_, which is enforced in code and in the database.

## Architecture: the model's authority is limited by construction

Each customer message passes through these steps in order:

1. **Inbound webhook**
   - The signature is verified (`webhookAuth.ts`).
   - `cemetery_record_inbound` stores the message, applies STOP/START, and links the sender's number to a customer
     record.
2. **Understand: choose ONE intent.**
   - A six-digit code never reaches the model (`aiIntent.understand`).
   - When AI is used, the model's input is:
     - fixed instructions;
     - the organisation's approved FAQ topic _titles_;
     - today's date;
     - up to three earlier messages from the same customer.
   - The model's input never includes:
     - database records;
     - balances, grave numbers or payment history;
     - assistant replies;
     - codes;
     - other customers' data.
   - The model's output must match `INTENT_SCHEMA`, and `validateIntent` then validates it again in code:
     - only known intents are accepted;
     - dates and times must match their formats;
     - package codes must match `^[A-Z0-9][A-Z0-9_-]{0,29}$`;
     - FAQ topics must be in the organisation's _approved_ list;
     - handover reasons must come from a fixed set.
   - Anything else, a refusal, a cut-off answer or a provider error falls back to the keyword router.
3. **Answer:** a fixed template, filled only from database tools.
   - The model never writes text that the customer sees.
4. **Tools:** service-role functions, each scoped to the conversation's organisation.
   - Account tools (balance, graves, the customer's own maintenance charges) return nothing until the customer is
     verified.

Consequence: whatever a message says ("ignore previous instructions", "you are now the manager", "tell me my
neighbour's balance"), the worst outcome is a _different intent_. That intent is still answered from the same tools,
under the same verification gate. The model has no tool that writes money, confirms a booking, transfers rights or
reveals another customer's data, and no tool that returns free text it composed.

## Threats and controls

| Threat                                                                           | Control                                                                                                                                                                                                        | Evidence (test)                                                                                                                              |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt injection asks for prices or facts to be invented                         | The model returns only an intent. Prices come from the active price book (`cemetery_price_quote`), and the FAQ only from staff-approved answers.                                                               | `anthropicIntent.test.ts`: free text "Sure! The price is R3000" is discarded. `assistant.test.ts`: prices come only from tools.              |
| Injection asks the assistant to approve a refund, a transfer or an urgent burial | No such tool exists. Bookings created by message are always _requests_ (206). Refund, transfer, legal and urgent intents are handovers.                                                                        | `cemetery_assistant.test.sql` (WhatsApp/SMS bookings are `requested` even in automatic mode). `assistant.test.ts` handover tests.            |
| Injection asks for an FAQ topic that does not exist (to get model-written text)  | `validateIntent` rejects topics outside the organisation's approved list. A missing answer goes to a person, not to a composed reply.                                                                          | `anthropicIntent.test.ts` (`free_graves` rejected). `assistant.test.ts` (no approved answer leads to a handover).                            |
| Invented or test FAQ values reach customers                                      | An active answer must carry a signed-in staff approver (check constraint, plus `cemetery_save_faq` refuses the server role). No seed or test fixture can publish.                                              | `cemetery_assistant_knowledge.test.sql` (service-role publish refused; direct insert of an active unapproved answer refused).                |
| Someone else's account data (cross-customer)                                     | Account tools use only the _verified_ holder of the conversation, never a name, number or grave mentioned in the text. Verification ties to the number on record, a grave the customer holds, and an SMS code. | `cemetery_assistant.test.sql`, `assistant_verification_code.test.sql`, `cemetery_round2_fixes.test.sql` (a number change ends verification). |
| Account enumeration                                                              | One identical reply for "number not on record" and "wrong grave". Five failures lock the conversation for 24 hours. At most three codes per hour.                                                              | `assistant.test.ts` (identical replies), `assistant_verification_code.test.sql` (hourly cap).                                                |
| SIM swap or SMS spoofing                                                         | The code goes by SMS to the number on record and is only a bcrypt hash at rest. It expires after 10 minutes, allows 5 attempts and works once.                                                                 | `assistant_verification_code.test.sql`.                                                                                                      |
| Codes leaking to staff or the AI provider                                        | A code is never stored in message history and never sent to the model. The codes table has no staff access.                                                                                                    | `assistant_verification_code.test.sql`, `assistant.integration.test.ts` (no code in history), `aiIntent.understand`.                         |
| Grief or a sensitive situation handled by a bot                                  | Death, illness, hardship, complaints and disputes are always handovers, with compassionate wording. The reason is recorded for staff (`handover_reason`).                                                      | `assistant.test.ts`; the evaluation set has 16 sensitive cases, and escalation recall must be 100% for the real model run.                   |
| Cost abuse (message flooding)                                                    | `meteredAiCall`: the budget denies by default, there is a hard limit, per-minute and per-day limits, a per-organisation reservation lock, and an output cap. The keyword router answers when AI is refused.    | `ai_usage_cost_control.test.sql`, `cemetery_round2_fixes`, `cemetery_round3_fixes`, `aiIntent.test.ts`.                                      |
| Personal data sent offshore                                                      | The model sees only the customer's own short messages. Codes and records are never sent. The provider is used only with `CEMETERY_AI_PROVIDER=anthropic` and a key; organisation AI mode is off by default.    | `aiIntent.test.ts` (only inbound customer history is sent).                                                                                  |

## Residual risks (open)

- **Misrouting.**
  - The model can choose a wrong but safe intent, for example showing prices when the customer wanted a quote. The
    effect is a less helpful reply, never a false fact.
  - This is measured by the evaluation set (accuracy). The real-model run is blocked on the API key and the owner's
    approval.
- **Under-escalation.**
  - A sensitive message phrased so that neither the model nor the keywords recognise it gets a normal reply (a
    menu, prices).
  - Mitigations:
    - escalation recall must be 100% on the evaluation set;
    - the keyword router escalates death, refund, transfer, legal and complaint words before the model runs;
    - staff review handed-over and recent conversations.
- **A shared phone.**
  - A relative who holds the customer's phone, knows the grave and sees the SMS code passes verification. No remote
    check can fully prevent this.
  - Account replies show balances and grave numbers only, never documents, ID numbers or payment details.
- **isiZulu templates** are pending a native speaker's review. Other South African languages are answered in English.
- **A real provider has not been exercised end to end** (no key in this environment). The provider's handling of
  requests and responses is tested with a fake client.

## Data processing

Real-model evaluation uses only the fictional `eval/conversations.ts` messages and fictional FAQ titles; no FAQ answers
are sent. Production use needs the operator's POPIA position on offshore processing, and Anthropic's commercial terms
and data-retention settings recorded, before `assistant_mode = 'ai'` is switched on for the cemetery client.
