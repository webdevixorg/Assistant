# PantryPulse Deployment, Security & WhatsApp Setup Guide (Phase 8)

> **Important Status Note:** WhatsApp integration code, signature verification, allowlist authorization, deduplication, and AI confirmation safeguards are implemented and verified with automated tests, **but WhatsApp is NOT live/operational until you configure the Meta WhatsApp Cloud API credentials, set the Vercel environment variables below, register the webhook in Meta Developers, and run live message tests.**

---

## 1. Additive Database Migration (Non-Destructive)

No existing tables, views, or PL/pgSQL functions were dropped or altered.  
Review and apply the purely additive migration in [migrations/002_security_audit_whatsapp.sql](../migrations/002_security_audit_whatsapp.sql):

- `public.security_audit_log` — immutable audit log for logins, utilization changes, refills, voids, WhatsApp messages, and ChatGPT actions.
- `public.pending_confirmations` — 5-minute server-side confirmation tokens for consequential write & void operations across stateless Vercel functions.
- `public.whatsapp_processed_messages` — idempotency table preventing duplicate webhook deliveries/retries from re-executing actions.
- `public.api_rate_limits` — persistent fixed-window rate-limiting buckets across serverless invocations.

Apply manually via Neon SQL Editor or `psql`:
```bash
psql "$DATABASE_URL" -f migrations/002_security_audit_whatsapp.sql
```

*(Until applied, rate limiting, deduplication, and confirmations gracefully fall back to in-memory storage, and audit events are still emitted to redacted structured server logs — applying the migration is strongly recommended for production Vercel serverless deployments.)*

---

## 2. Required Vercel Environment Variables

Configure all variables in **Vercel Dashboard → Project Settings → Environment Variables** (Server-only; **never** prefix with `VITE_`):

### Database & Web Authentication
| Variable | Required | Purpose & Generation |
|---|---|---|
| `DATABASE_URL` | **Yes** | Neon PostgreSQL connection string (`?sslmode=require`). |
| `SESSION_SECRET` | **Yes** | 32+ char random secret for signing `HttpOnly` session cookies. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `APP_AUTH_PASSCODE_HASH` | **Yes** (preferred) | `scrypt:<saltHex>:<hashHex>` hash of your sign-in passcode. Generate: `node --input-type=module -e "import { hashPasscodeScrypt } from './server/security/auth.ts'; console.log(hashPasscodeScrypt('YOUR_STRONG_PASSCODE'))"` |
| `APP_AUTH_PASSCODE` | Alternative | Plain passcode (only if `APP_AUTH_PASSCODE_HASH` is not set). |

### Groq AI Provider
| Variable | Required | Purpose |
|---|---|---|
| `GROQ_API_KEY` | **Yes** | Groq Cloud API key from [console.groq.com/keys](https://console.groq.com/keys). |
| `GROQ_MODEL` | Optional | Defaults to `openai/gpt-oss-120b`. |

### Meta WhatsApp Cloud API (Independent from Web & ChatGPT)
| Variable | Required | Purpose |
|---|---|---|
| `WHATSAPP_VERIFY_TOKEN` | **Yes** | Random secret string you enter in both Vercel and Meta Webhook setup. |
| `WHATSAPP_APP_SECRET` | **Yes** | Meta App Secret (**Meta Developers → App Settings → Basic → App Secret**) used to verify `X-Hub-Signature-256`. |
| `WHATSAPP_ACCESS_TOKEN` | **Yes** | Permanent System User access token with `whatsapp_business_messaging` permission. |
| `WHATSAPP_PHONE_NUMBER_ID` | **Yes** | Phone Number ID from **WhatsApp → API Setup** in Meta Developers. |
| `WHATSAPP_ALLOWED_PHONES` | **Yes** | Comma-separated allowlisted E.164 phone numbers without `+` (e.g. `94771234567`). All other senders are silently denied and audit-logged. |
| `WHATSAPP_GRAPH_API_VERSION` | Optional | Defaults to `v22.0`. |

### ChatGPT Custom GPT Actions (Independent from Web & WhatsApp)
| Variable | Required | Purpose |
|---|---|---|
| `CHATGPT_BEARER_TOKEN` | **Yes** (for ChatGPT) | Dedicated 32+ char bearer token for `/api/chatgpt/actions` and `/api/chatgpt/openapi`. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |

---

## 3. Meta WhatsApp Cloud API Configuration Steps

1. Go to [Meta for Developers](https://developers.facebook.com/) and create/open a **Business** app with the **WhatsApp** product added.
2. Under **App Settings → Basic**, copy the **App Secret** → set as `WHATSAPP_APP_SECRET` in Vercel.
3. Under **WhatsApp → API Setup**:
   - Copy the **Phone Number ID** → set as `WHATSAPP_PHONE_NUMBER_ID` in Vercel.
   - Add your personal WhatsApp number as a test recipient (or attach a production business phone number).
4. Create a **System User** in Meta Business Settings, assign it to your WhatsApp Business Account, and generate a **Permanent Access Token** with `whatsapp_business_messaging` and `whatsapp_business_management` → set as `WHATSAPP_ACCESS_TOKEN` in Vercel.
5. Set `WHATSAPP_ALLOWED_PHONES` to your E.164 phone number (digits only, e.g. `94771234567`).
6. Redeploy on Vercel so all environment variables are active.

---

## 4. Webhook URL & Verification Setup

1. In **Meta Developers → WhatsApp → Configuration → Webhook**, click **Edit**:
   - **Callback URL:** `https://assistant-smocky.vercel.app/api/whatsapp/webhook`
   - **Verify Token:** exact value of `WHATSAPP_VERIFY_TOKEN` configured in Vercel.
2. Click **Verify and Save** — Meta sends a `GET` challenge request, which `/api/whatsapp/webhook` validates using timing-safe comparison and echoes `hub.challenge`.
3. Under **Webhook Fields**, click **Manage** and subscribe to **`messages`**.

---

## 5. Testing Incoming & Outgoing WhatsApp Messages

### Step A — Verify the GET handshake
```powershell
Invoke-WebRequest "https://assistant-smocky.vercel.app/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=YOUR_VERIFY_TOKEN&hub.challenge=hello123"
```
Expected: HTTP `200` with body `hello123`. Wrong token must return `403`.

### Step B — Live Read Query Tests (from your allowlisted WhatsApp phone)
Send:
- `"What is currently available in my pantry?"`
- `"Which products are running low?"`
- `"How much did I spend at Glomark?"`
- `"Show my latest Keells receipts."`

Verify the returned items, prices, and totals match your Neon database records.

### Step C — Live Write & Confirmation Safeguard Tests
1. Send: `"Set the utilization of product UNI-0001 to 40%."`
2. Verify PantryPulse replies with a summary + `CNF-...` token and **does not** modify the database yet.
3. Reply `"CANCEL"` → verify no DB change occurred.
4. Repeat and reply `"YES"` → verify the database updates and PantryPulse replies with confirmation.
5. Test an unallowlisted phone number → verify no reply is sent and `whatsapp.message` (`status: "denied"`) appears in `public.security_audit_log`.

---

## 6. ChatGPT Custom GPT Actions Setup

1. Download or fetch the OpenAPI 3.1 spec from [docs/chatgpt-openapi.yaml](./chatgpt-openapi.yaml) (or `GET https://assistant-smocky.vercel.app/api/chatgpt/openapi` with `Authorization: Bearer <CHATGPT_BEARER_TOKEN>`).
2. In ChatGPT Custom GPT → **Actions** → paste the OpenAPI schema.
3. Set **Authentication** to **API Key → Bearer** and enter `CHATGPT_BEARER_TOKEN`.
4. Add instruction: *"Always present the returned confirmation summary to the user and obtain explicit approval before calling `confirm_action`."*

---

## 7. Security Improvements Summary

- **Zero unauthenticated API endpoints:** All `/api/*` routes enforce signed `HttpOnly; SameSite=Lax; Secure` web sessions, independent `CHATGPT_BEARER_TOKEN` bearer auth, or Meta `X-Hub-Signature-256` + phone allowlist.
- **Zero hardcoded credentials:** All passcodes, secrets, tokens, and DB URIs come strictly from server environment variables.
- **ACID transactional DB writes:** `handleLogRefill` and `handleVoidReceipt` execute inside `BEGIN ... COMMIT` transactions with `pg_advisory_xact_lock`, duplicate receipt rejection (`409`), existence validation (`404`), and automatic rollback on failure.
- **Strict input validation & SQL injection defense:** Regex/range validation on all product IDs, receipt IDs, dates, utilization `0–100`, quantities, prices, and discounts, plus 100% parameterized SQL queries.
- **Two-step confirmation for all AI writes & voids:** Neither WhatsApp nor ChatGPT can directly mutate or delete records without consuming a short-lived actor-bound confirmation token.
- **Rate limiting, audit logging & secret redaction:** Persistent PostgreSQL rate limits, immutable audit records, and automatic redaction of tokens/passwords/URIs in logs.
- **Security headers:** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.

---

## 8. Remaining Limitations

1. **WhatsApp not yet live:** Requires you to configure Meta App Secret, Permanent Access Token, Phone Number ID, Verify Token, Allowed Phones, and subscribe the webhook in Meta Developers, followed by live message testing.
2. **Migration 002 not yet applied to Neon:** Run [migrations/002_security_audit_whatsapp.sql](../migrations/002_security_audit_whatsapp.sql) against Neon so audit logs, rate limits, pending confirmations, and webhook deduplication persist across stateless Vercel serverless invocations.
3. **Single-owner web auth model:** Uses a single server passcode (`APP_AUTH_PASSCODE_HASH`) suitable for a personal/household PantryPulse instance; multi-user RBAC would require a dedicated `users` table or OAuth/OIDC provider.
4. **Media/voice WhatsApp messages:** Only text WhatsApp messages are currently processed; image receipt OCR over WhatsApp is intentionally disabled until explicitly requested.
