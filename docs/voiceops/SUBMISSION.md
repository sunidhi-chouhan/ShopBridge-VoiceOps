# ShopBridge VoiceOps: submission answers

**Tagline:** Your Business. Your Language. One Voice.
Items marked **[MEASURED]** come from this repo's own runs (see `SCENARIO_RESULTS.md` and the Overview tab). Items marked
**[ASSUMPTION]** are inputs you should replace with your own field data. Nothing here is a made-up performance claim.

## Gemini on Google Cloud: how the enterprise stack is used

Every model call runs on **Gemini through Vertex AI in our own Google Cloud project** (`asia-south1`, Mumbai), next to the app
on Cloud Run and the data in Cloud SQL. API keys remain only as a fallback.

| Gemini capability | Where it is used | Code |
|---|---|---|
| **Gemini Live on Vertex AI** (`gemini-3.8-live`, native audio, bidirectional streaming) | The seller's voice agent: Hindi, Hinglish, Tamil/Tanglish and English, with mid-sentence corrections and barge-in | `server/voiceops/live.ts` |
| **Function calling** | The voice agent's tools (orders, returns, stock, offers, messages, purchase orders, refunds, undo), declared by the orchestrator; Gemini proposes calls, the server decides | `server/voiceops/orchestrator.ts` |
| **Agentic design: multi-agent team** | A Supervisor plans with Gemini and hands work to Operations-monitor, Customer-comms, Inventory and Support-triage agents; every step is stored and drawn live | `server/agents/team.ts` |
| **Reasoning trace on every proposal** | Facts, each rule checked, verdict and a plain-language "why": Gemini proposes, rules decide | `server/agents/reasoning.ts` |
| **Proactive co-pilot** | Stockout and SLA-breach forecasts, courier delays and supplier restock run through a scan every 15 min (Cloud Scheduler); each alert carries a ready tool call that still needs a human yes | `server/copilot/` |
| **Structured output (JSON mode)** on Gemini Flash (`gemini-3.5-flash`, `-lite` in Mumbai, `gemini-3.7-flash` global fallback) | Support triage, chat insights (every theme backed by a verified verbatim quote), smart replies, multilingual daily digest | `server/assist.ts`, `server/triage.ts`, `server/copilot/insights.ts` |
| **Multimodal (vision)** | Product listing drafted from the cover photo | `server/listing.ts` |

**Enterprise controls**
- **Identity, not keys:** Cloud Run calls Vertex AI as its own service account (`roles/aiplatform.user`), so no model key ships
  with the app. Database and chat secrets live in Secret Manager.
- **Data residency and latency:** model, app and database all sit in Mumbai. Measured reply latency is p50 598 ms in hold-to-talk mode
  ([VALIDATION.md](VALIDATION.md)).
- **Human approval is enforced by the server, not the model:** writes go through one orchestrator (ownership, policy, idempotency,
  audit, undo). **Critical** actions (refunds, cancellations, price changes, large purchase orders) need an on-screen tap; no spoken
  "yes" and no agent can approve them.
- **Billing and spend limits:** usage is billed to the project and capped by per-IP, concurrent-session and daily audio-minute limits.

**Gemini Enterprise app:** the agent runs on Gemini via Vertex AI. It is not yet published as an agent inside the Gemini Enterprise
app; that integration is the next step, once our trial is enabled.

## 1. Target user and setting
An independent seller on an Indian marketplace (handmade goods, D2C, home business) packing orders at a counter, a spare room or a small
godown. Hands are busy, phone or laptop sits on a shelf, the room is noisy (machines, street, family), and the seller speaks Hindi,
Hinglish, Tamil/Tanglish or English, often switching mid-sentence.

## 2. Operational friction
Routine order operations need several screens and many taps: find the order, check status, update it, open the customer chat, write a
message, start a return, adjust stock. Sellers skip updates, so delayed orders go unannounced, customers escalate to support, and returns
sit unprocessed. VoiceOps replaces "find, tap, type" with one spoken sentence and a spoken yes.

## 3. Action execution path
speech -> Gemini Live (native audio, function calling) -> server relay (`server/voiceops/live.ts`) -> orchestrator
(`orchestrator.ts`: ownership, policy, approval bound to exact arguments, idempotency, audit) -> PostgreSQL orders/products/returns and the
Nexconn order chat -> spoken confirmation, transcript, action timeline and Activity log.

- **Read** tools run at once. **Writes** are two-phase: the agent receives a read-back, says it aloud, and nothing changes until the
  seller approves by voice or by tapping. Spoken approval is checked against the server's own transcript of what the seller said (not the
  model's claim) and understands Latin and Devanagari spellings of yes/no.
- **Exceptions:** order already shipped (cancel blocked), return window closed, duplicate return, unknown or ambiguous order number or
  product, negative stock, out-of-policy quantity, expired or duplicate approvals, low-confidence audio (agent asks to repeat).
- **Human in the loop:** every write needs approval; `request_human_review` escalates unclear or risky requests; refunds are never
  automated. **Undo** is available for status, cancel, return and stock changes.
- **Visibility:** live tool timeline with milliseconds, approval cards, Activity log marking human involvement, Overview metrics.

### Multi-agent system and reasoning engine
- **Agent team** (`server/agents/team.ts`, Voice AI → *Agent network*): an **Operations monitor** observes the shop; the **Supervisor** plans
  with Gemini (JSON, with a rule-based fallback) and hands tasks to specialists: **Customer-comms** (drafts delay updates with Gemini),
  **Inventory** (proposes restocks) and **Support-triage** (Gemini triage and a recommended resolution for the support desk). Every
  observation, plan, handoff, proposal and decision is stored as a step and shown live on an agent diagram.
- **Reasoning engine** (`server/agents/reasoning.ts`): every proposal, from the voice agent or any team agent, gets a decision trace: facts
  considered, each shop rule checked (passed or failed, why), a verdict (*allowed*, *needs your yes*, *blocked*, *escalate to a person*) and
  a plain-language explanation. Gemini proposes; the rules decide. The voice timeline shows it as a **Why** panel.
- **Safe autonomy:** agents never write data themselves. Their proposals go through the same orchestrator (ownership, policy,
  idempotency, audit) and wait for a human approval; the seller can start the team by voice ("team ko shop check karne do").

### Where Gemini automates the work (all suggestions or approved actions; nothing moves money)
| Who | Automation | Gemini | Human control |
|---|---|---|---|
| Seller | Voice agent: orders, status, cancel, returns, stock, customer messages, undo | Gemini Live native audio + function calling | Spoken or tapped approval of every change |
| Seller | Proactive briefing when a session opens (delayed orders, low stock, pending approvals) | Gemini Live | Agent only suggests the next step |
| Seller | One approval sends a personalised delay update to every delayed customer | Gemini Live | One read-back, one yes |
| Seller | Special-price offers by voice (offer card posted to the buyer) | Gemini Live | Approval; over 50% off is blocked and goes to a human |
| Seller | Product listing drafted from the cover photo (name, description, category, price suggestion) | Gemini Flash vision | Seller reviews, sets the price, saves |
| Seller, support | Smart replies written from the live conversation, in the user's language | Gemini Flash | Tap to put in the composer, edit, send |
| Support | Triage of every open case: summary, urgency, buyer mood, suggested resolution; queue sorted by urgency | Gemini Flash (JSON) | Policy overrides the model (no return outside 7 days; refunds always human); agent proposes, buyer confirms |
| Support | Reply drafts grounded in the order record | Gemini Flash | Agent edits and sends |
| Owner, team, customers | Daily digest in English, Hindi, Tamil, Hinglish | Gemini Flash | Read-only, from database facts |

**Resilience:** voice and text calls go to Vertex AI in Mumbai first. Text features then fall back to `-lite` and a global
Flash model, so a busy or retired model does not take a feature down. If Vertex AI is unreachable, calls fall back to a pool of
API keys that rotate, fail over and rest a failing key. The pre-demo check tests Vertex AI and every key, never showing key values.

## 4. Commercial viability
The ROI case is built from per-workflow unit numbers this app measures itself, multiplied by business inputs you set.
Everything is on **Voice > Overview**.

| Input | Where it comes from | Status |
|---|---|---|
| Voice seconds per workflow | All session audio (in + out) / completed workflows. Includes greetings and lookups, so it overstates voice time and understates the saving | **[MEASURED]** |
| AI cost per workflow | Audio minutes x Google's paid-tier list price for Gemini 3.8 Live ($0.005/min in, $0.018/min out, checked 13 Nov 2026). Excludes text tokens | **[MEASURED]** minutes, list price |
| Manual seconds, taps and keystrokes per task | **Manual baseline** stopwatch: the seller starts it, does the job by tapping through the normal screens, presses Done. The median over all timed runs is used per task | **[MEASURED]** once timed; until then **[ASSUMPTION]** (90-240 s), badged "assumed" in the UI |
| Taps by voice | Approvals confirmed by tapping instead of speaking, over the same tasks | **[MEASURED]** |
| Errors avoided | Actions blocked by policy (cancel after dispatch, closed return window, duplicates, unknown orders) | **[MEASURED]** |
| Sellers, workflows per day, working days, value of a seller's hour, ₹/USD, hosting per seller, subscription price | ROI calculator fields, saved per browser | **[ASSUMPTION]**, yours to set |

**Outputs (ROI calculator):** per seller per month: hours saved, value of time saved, AI cost, platform margin, seller net after
the subscription; at N sellers: hours saved, revenue, AI spend, gross margin. **Copy summary** puts the current figures on the
clipboard for this document.

**How the cost scales:** AI cost per workflow is audio minutes x list price (output audio costs 3.6x input), so it grows
linearly with talk time. The levers are short, acknowledge-first replies, push-to-talk on mobile and doing several actions per
session. Whether a seller comes out ahead depends on the real manual time, which is why it is measured rather than assumed.

**Before submitting:** time each of the five tasks at least 3 times (ideally 5 to 10 real sellers on their own phones), run
the demo workflows by voice, set the calculator inputs to your own pricing and volumes, press **Copy summary** and paste the
result here:

> _(paste ROI summary here)_

**Language coverage [MEASURED]:** Hindi, Hinglish, English and Tamil/Tanglish scenarios pass with real Gemini speech (Tamil drafted
customer message in Tamil script). Other Indic languages are untested and should be listed as "to validate" until tested.

## Measured results (the seller's own recordings, deployed stack)
See [VALIDATION.md](VALIDATION.md): 196 real-voice cases on Cloud Run + Vertex AI in Mumbai, with real godown, market and TV noise.
- Clean speech: 27/28 handled correctly. With background noise at 10 and 5 dB SNR, hold-to-talk mode: 26/28.
- Reply latency: p50 598 ms / p95 1,287 ms (hold-to-talk); p50 980 ms / p95 1,648 ms (automatic turn detection, which includes a
  deliberate 600 ms pause so mid-sentence corrections work).
- **Wrong changes executed: 0 of 196.** The two wrong proposals stopped at the approval step.

The earlier synthetic-speech runs are in `SCENARIO_RESULTS.md`.

## Known limits (state them)
- Sub-second at the median, not at p95; multi-tool requests are slower.
- With background noise as loud as the seller (0 dB SNR), accuracy drops to 68% even in hold-to-talk mode.
- Supplier and courier are simulated behind pluggable connectors (`server/copilot/connectors.ts`).
- Demo orders other than 1042 and 1050 have no chat room, so messages for them are recorded but not delivered.
- Cost excludes text tokens and hosting. Time saved uses an assumed baseline.
- Single server instance (in-memory session caps).

## Bonus extension
Overview > Daily digest turns the day's agent activity into a summary for the owner, the packing team or waiting customers in English,
Hindi, Tamil or Hinglish, using only database facts.
