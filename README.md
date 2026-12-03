# CY-CHATS

**A second layer. A safer space.**

![Live](https://img.shields.io/badge/live-cy--chats--xxax.arcada.app-1D5743) ![License](https://img.shields.io/badge/license-MIT-green) ![Stack](https://img.shields.io/badge/React%2019-TypeScript%20%2B%20Vite-3178C6) ![Crypto](https://img.shields.io/badge/E2EE-AES--256--GCM%20%2B%20RSA--OAEP--2048-2B7A5A)

**CY-CHATS** is an end-to-end encrypted messaging web app. Anyone can create an account with an email address or a Google account, protect it with an authenticator app (TOTP), and exchange messages, media and calls that are encrypted and decrypted **entirely in the browser** — the server stores only ciphertext it cannot read.

- 🔗 **Live app:** [cy-chats-xxax.arcada.app](https://cy-chats-xxax.arcada.app/)
- 📦 **Repository:** [muhammadtalha3893/CY-CHATS](https://github.com/muhammadtalha3893/CY-CHATS)

> **Status:** working product prototype · not independently audited · honest about limits (see [Threat model](#threat-model) and [Known limitations](#known-limitations)).

---

## Table of contents

1. [How it works](#how-it-works)
2. [Features](#features)
3. [Security architecture](#security-architecture)
4. [Threat model](#threat-model)
5. [Privacy model](#privacy-model)
6. [Tech stack](#tech-stack)
7. [Project structure](#project-structure)
8. [Getting started](#getting-started)
9. [Environment variables](#environment-variables)
10. [API overview](#api-overview)
11. [Testing](#testing)
12. [Deployment](#deployment)
13. [Known limitations](#known-limitations)
14. [Roadmap](#roadmap)
15. [Security policy](#security-policy)
16. [Credits](#credits)
17. [License](#license)

---

## How it works

```
┌─────────────────────────── BROWSER (trust boundary) ───────────────────────────┐
│                                                                                │
│  Firebase Auth SDK ──► id_token        (Google sign-in or email + password)    │
│                                                                                │
│  First run:                                                                    │
│    · RSA-OAEP-2048 keypair generated locally (Web Crypto)                      │
│    · private key wrapped with your passphrase:                                 │
│        PBKDF2-SHA-256 (210,000 iterations, 16-byte salt) → AES-256-GCM         │
│    · public key + wrapped bundle uploaded — plaintext key never leaves         │
│                                                                                │
│  Sending a message:                                                            │
│    · fresh AES-256-GCM key per message → encrypt plaintext                     │
│    · wrap that key with the recipient's pinned RSA public key                  │
│    · POST { iv, wrapped_key, ciphertext, tag }                                 │
│                                                                                │
│  Receiving:                                                                    │
│    · unwrap per-message key with your unlocked private key → decrypt locally   │
│    · media: decrypt blobs in memory → blob: URLs (never persisted)             │
│    · calls: WebRTC with DTLS-SRTP (media never touches the server)             │
└──────────────┬─────────────────────────────────────────────────────────────────┘
               │  same-origin /api/*  (edge proxy: allow-list, Origin check,
               │  X-Internal-Key injected server-side, streaming 32 KB body cap)
┌──────────────▼────────────── BACKEND (no plaintext access) ────────────────────┐
│  · verifies Firebase ID tokens      · TOTP (RFC 6238) + replay protection      │
│  · scrypt password hashing          · recovery codes (SHA-256, single use)     │
│  · contact-request model            · public-key registry (contacts only)      │
│  · ciphertext-only message store    · per-account / per-IP rate limits → 429   │
└────────────────────────────────────────────────────────────────────────────────┘
```

## Features

**Authentication**
- Sign in with **Google** (Firebase Authentication, account chooser) or **email + password** (hashed server-side with scrypt; minimum length enforced server-side, not just in the UI).
- Mandatory **TOTP two-factor authentication** (Google Authenticator, Authy, 1Password…): QR enrolment rendered locally — no external QR service, no tracking.
- **Replay protection:** a TOTP timestep can never be accepted twice. Sign-in codes cannot be reused for sensitive actions; key replacement demands a code strictly newer than both the sign-in step and the last key-affecting step.
- **Recovery codes:** eight single-use codes, SHA-256-hashed at rest, shown exactly once.

**Encryption**
- Per-message **AES-256-GCM** with a fresh 256-bit key and 96-bit random IV; per-recipient key wrapping via **RSA-OAEP-2048** against their pinned public key.
- **Passphrase-locked private key** — the unwrapped key exists only in memory; a page reload locks it again behind the key-locked banner. The passphrase never leaves the browser.
- **Safety numbers:** 60-digit (12 × 5) verification numbers computed from both users' canonical public JWKs — identical on both devices.
- **Key pinning with a blocking key-change modal:** if a contact's key changes, sending is disabled until the new safety number is confirmed — old/new fingerprints shown side by side.

**Messaging, media & calls**
- Encrypted text with a 2,000-character composer, inbox/sent folders, live mailbox.
- **Emojis & reactions** — emojis are UTF-8 text inside the same encrypted envelope; reactions are tiny encrypted messages rendered as chips.
- **Encrypted images & video** — files are re-encoded/metadata-stripped and encrypted **in the browser** before upload; the server stores opaque ciphertext blobs; decryption happens only in the recipient's browser (thumbnails, lightbox, inline playback).
- **1:1 voice & video calls** over WebRTC with **DTLS-SRTP** (built-in E2EE) and **call safety-number verification** — both screens derive a 60-digit number from the connection's DTLS fingerprints so both parties can confirm nobody is in the middle. Missed/declined calls persist as encrypted timeline events.

**Contacts & privacy**
- **Contact-request model:** the directory shows only people who **accepted your request** — never every account. Messaging, key lookup and calls are restricted to accepted contacts, enforced server-side.
- **Emails are private:** no API response contains another user's email. Others appear by display name and an opaque identifier; you see your own email only.

**Interface**
- **Security & Cryptography Inspector:** live key vault, computed fingerprints, a real **AEAD tamper simulator** (edit live AES-GCM ciphertext and watch `crypto.subtle.decrypt` reject the tag), stored-vs-decrypted comparison, and an honest feature comparison with WhatsApp/Telegram.
- **Light & dark themes** (warm paper / black), persisted, no flash on load, AA contrast.
- Responsive from 360px; keyboard accessible; `prefers-reduced-motion` respected; focus-trapped modals with `aria-live` status.

## Security architecture

| Layer | Control |
| --- | --- |
| Transport | HTTPS + HSTS (preload) end to end |
| Headers | `Content-Security-Policy` (script hashed, no `unsafe-inline`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`; `Cache-Control: no-store` on `/api/*` |
| Edge proxy | Endpoint **allow-list**, same-`Origin` enforcement on every state-changing request, `X-Internal-Key` injected from server-side env only, **streaming body cap that rejects before buffering** |
| Sessions | HttpOnly · SameSite cookies, server-side session store, idle expiry, verified-flag gating |
| Identity | Firebase ID tokens verified server-side (signature, issuer, audience, expiry, `email_verified`) |
| Passwords | Server-side scrypt hashing; policy enforced server-side |
| TOTP | Server-side secrets, ±1 step window, monotonic step enforcement (replay-proof) |
| Abuse | Per-account and per-IP rate limits with `429` + `Retry-After`; the client renders live cooldowns |
| Keys | RSA ≥ 2048-bit and JWK parameter validation before storage; private-key bundles validated (`iv/ct/salt/iter`, bounded iterations) |
| Messages & media | Ciphertext + IV + wrapped key + tag only — plaintext and decrypted media exist solely in browser memory |
| Calls | DTLS-SRTP media path; signalling relayed only between accepted contacts, addressed by opaque ids |

## Threat model

**Protects against**
- Server or database compromise — stored data is ciphertext; password hashes and TOTP secrets are separate from key material.
- Passive network interception — TLS plus end-to-end encryption on messages, media and calls.
- Stolen Google/email password — TOTP is required on every sign-in.
- Silent key substitution — pinned fingerprints surface any contact key change and block sending until verified.
- Credential-stuffing bursts — per-account and per-IP throttling.
- CSRF and cross-site framing — Origin checks, `SameSite` cookies, `frame-ancestors 'none'`.

**Does not protect against**
- A compromised browser or device (malware sees what you see).
- A lost encryption passphrase (previous messages are unrecoverable — by design; there is no reset link and no support override).
- Traffic-analysis metadata: the server necessarily sees sender/recipient identifiers, timestamps, sizes, and that a call happened plus its duration.
- Server-side key substitution **before first contact** (trust-on-first-use). Pinning plus safety-number verification is the mitigation — verify new contacts out of band.
- Post-quantum adversaries (RSA-2048 / AES-256 today; post-quantum key exchange is on the roadmap).

**Honesty rule:** the product never claims "the server can never read your messages" and never uses "military-grade". Where a capability is missing, it says *not yet* — in the app's comparison table and in this README.

## Privacy model

- Your email is visible **only to you** (account chip and your own directory card).
- Other users are identified by **display name + opaque internal id**; contacts, messages, media, call events and key lookups carry no third-party emails.
- The directory lists **accepted contacts only**; a contact request is sent to an exact email address (the one deliberate trade-off: the requester already knows the address), and everything after that stays email-free.
- Message content, media and call audio/video are never readable by the server.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19 + TypeScript, Vite 7, Tailwind CSS 4, framer-motion, lucide-react, react-router |
| Crypto | Web Crypto API — RSA-OAEP-2048, AES-256-GCM, PBKDF2-SHA-256, SHA-256 |
| Auth | Firebase Authentication (Google provider + email/password), server-side ID-token verification |
| TOTP | RFC 6238, server-side secrets, replay-proof step enforcement |
| Calls | WebRTC / `RTCPeerConnection`, DTLS-SRTP, public STUN; TURN with short-lived credentials on the roadmap |
| Edge proxy | Cloudflare Pages Function (`functions/api/[[path]].js`) on the live deployment; Vercel variant (`middleware.js` + `vercel.json`) in repo |
| Backend | Hosted API service (auth, TOTP, keys, contacts, messages) behind `BACKEND_URL` + `INTERNAL_KEY` |
| QR / scanning | `qrcode` + `jsqr`, bundled locally |

## Project structure

```
├─ index.html                 app shell (theme boot script, CSP-friendly)
├─ middleware.js              edge security headers (Vercel variant)
├─ vercel.json                headers + routing (Vercel variant)
├─ public/
│  ├─ _headers                edge security headers (Cloudflare Pages variant)
│  ├─ favicon.svg
│  └─ screenshots/            dashboard — light & dark
├─ functions/api/
│  └─ [[path]].js             same-origin /api/* edge proxy: allow-list, Origin
│                             check, X-Internal-Key, streaming 32 KB body cap
├─ src/
│  ├─ main.tsx                entry
│  ├─ app.ts                  routing, auth flow, dashboard, compose, inspector
│  ├─ api.ts                  fetch wrapper (same-origin /api, credentials)
│  ├─ crypto.ts               RSA / AES-GCM / PBKDF2, safety numbers, pinning
│  ├─ calls.ts                WebRTC signalling, DTLS-fingerprint SAS verification
│  ├─ emojis.ts               emoji + encrypted reactions
│  ├─ pins.ts                 pinned-key store (localStorage)
│  ├─ qr.ts                   inline QR rendering for TOTP enrolment
│  ├─ screens.ts              screen templates
│  ├─ icons.ts                inline SVG icon set
│  └─ index.css               design system — light + dark token sets
├─ eslint.config.js
├─ tsconfig*.json
├─ vite.config.ts
├─ LICENSE (MIT)
└─ README.md
```

## Getting started

```bash
# 1. clone and install
git clone https://github.com/muhammadtalha3893/CY-CHATS.git
cd CY-CHATS
npm install

# 2. configure environment (see table below)
cp .env.example .env.local    # then fill in the VITE_FIREBASE_* values

# 3. run
npm run dev            # dev server with HMR
npm run build          # type-checks (tsc -b) and produces dist/
npm run lint           # eslint
```

## Environment variables

| Variable | Where | Purpose |
| --- | --- | --- |
| `VITE_FIREBASE_API_KEY` | build env | Firebase web API key (public by design; restrict by HTTP referrer in Google Cloud Console) |
| `VITE_FIREBASE_AUTH_DOMAIN` | build env | `<project-id>.firebaseapp.com` |
| `VITE_FIREBASE_PROJECT_ID` | build env | Firebase project used for ID-token verification |
| `BACKEND_URL` | edge/serve env (secret) | Base URL of the auth/keys/messages backend service |
| `INTERNAL_KEY` | edge/serve env (secret) | Shared secret injected as `X-Internal-Key` by the proxy — **never** shipped to clients |

The build **fails** if Firebase variables are missing — a misconfigured deployment must never reach users. The `INTERNAL_KEY`/`BACKEND_URL` pair lives only in the edge proxy's environment (Cloudflare Pages / Vercel dashboard), never in the repo or the client bundle.

## API overview

All client calls go through the same-origin proxy (`/api/*`); the proxy forwards only allow-listed paths to the backend with `X-Internal-Key`. Errors are JSON `{ "error": "…" }` with appropriate status codes (`400/401/403/404/409/413/429`); login failures use a single generic message to prevent user enumeration.

| Endpoint | Method | Guards | Purpose |
| --- | --- | --- | --- |
| `/api/health` | GET | — | Liveness probe |
| `/api/auth/signup` | POST | Origin, rate-limited | Create account (Google ID token or email + password) |
| `/api/auth/login` | POST | Origin, rate-limited | Sign in → next step (`verify` / `enroll`) |
| `/api/auth/enroll` | POST | Session | Issue TOTP secret + otpauth URL |
| `/api/auth/enroll/confirm` | POST | Session, OTP rate limit | Confirm first code → recovery codes |
| `/api/auth/verify` | POST | Session, OTP rate limit | Verify current code (replay-proof) |
| `/api/auth/recovery` | POST | Session, OTP rate limit | Consume a single-use recovery code |
| `/api/auth/me` | GET | Session | Session state → routing |
| `/api/auth/logout` | POST | Origin, session | Destroy session |
| `/api/auth/keys` | GET/POST | Session; replacement needs **fresh TOTP** | Public-key registry + wrapped private bundle (contacts-only lookup) |
| `/api/contacts` | GET | Session | Accepted contacts only — display names, no emails |
| `/api/contacts/request` | POST | Session, rate-limited | Send a contact request (generic response, no enumeration) |
| `/api/contacts/requests[/{id}/accept|decline]` | GET/POST | Session, recipient-only | Incoming/outgoing requests; accept / decline |
| `/api/messages` | GET/POST | Session, accepted contacts, rate-limited | Ciphertext-only send/receive |
| `/api/media` | POST/GET | Session, accepted contacts, size-capped | Ciphertext blob upload/fetch |
| `/api/calls` | WS/POST | Session, accepted contacts | Call signalling relay (opaque ids only) |

## Testing

```bash
npm run lint     # eslint over the whole tree
npm run build    # tsc -b type-check + production build
```

Manual smoke checklist for every deployment (two real accounts, two browsers):

1. Sign up → enrol a real authenticator from the QR → save recovery codes → create the encryption passphrase.
2. A sends a contact request to B; B accepts; both directories then show each other — and only each other.
3. A ↔ B exchange encrypted messages, an image and a video; both compute the same 60-digit safety number; a key replacement on one side triggers the blocking key-change modal on the other.
4. Fresh browser, same account: key starts locked; wrong passphrase errors; correct passphrase unlocks.
5. A voice/video call connects, SAS numbers match on both screens, mute/hangup work; a declined call shows as "Missed".
6. Network tab across the whole flow: **no email other than your own appears anywhere**, and fetched media blobs are undecryptable ciphertext.

## Deployment

1. **Firebase Console** — enable the Google provider; add your production domain under *Authentication → Settings → Authorized domains*.
2. **Edge/hosting** — deploy the frontend + `functions/api` proxy (Cloudflare Pages, as used by the live deployment) or the Vercel variant (`middleware.js` + `vercel.json`); set `BACKEND_URL` and `INTERNAL_KEY` as **server-side secrets** in the dashboard.
3. **Backend service** — the auth/TOTP/keys/contacts/messages service must be reachable at `BACKEND_URL` and must accept the same Firebase project's ID tokens.
4. **Verify headers** after deploy: `curl -sI https://your-domain | grep -iE 'content-security|x-frame|x-content|referrer'`.
5. **Restrict the Firebase API key** in Google Cloud Console to your domains (HTTP referrers).

## Known limitations

- **Dual-platform config:** the repo carries both the Cloudflare Pages proxy (`functions/api/[[path]].js`, used by the live deployment) and Vercel variants (`middleware.js`, `vercel.json`). Deploy to one platform and remove the other's files to keep a single source of truth for headers.
- **32 KB proxy body cap:** the edge proxy streams and enforces a 32 KB request cap — large media uploads must use chunked/direct-to-storage paths rather than one proxied request.
- **Calls use public STUN only.** Same-network calls connect reliably; restrictive NATs need a TURN server (short-lived credentials — on the roadmap). This limitation is stated honestly in the app.
- **Backend not in this repo:** the API service is deployed separately; this repository contains the full client and the edge proxy.
- No automated e2e suite is committed yet (see Roadmap); the manual checklist above is the current acceptance gate.

## Roadmap

| Item | Status |
| --- | --- |
| Contact-request model + email-free API projection (accepted-contacts-only messaging) | **implemented** |
| Emojis, reactions, encrypted images/video, 1:1 encrypted calls with call SAS verification | **implemented** |
| Email verification at signup (prevents address squatting) | planned |
| Password reset that cannot bypass TOTP; session rotation; "sign out everywhere" | planned |
| Firebase App Check + breached-password check (k-anonymity) | planned |
| TURN server with short-lived credentials for calls across restrictive NATs | planned |
| Passkeys/WebAuthn as a second factor; key-directory transparency (fingerprint history) | planned |
| Automated end-to-end test suite committed to this repo | planned |
| Group chats, disappearing messages, post-quantum key exchange | exploratory |

## Security policy

- **Found a vulnerability?** Please report privately via [GitHub Security Advisories](https://github.com/muhammadtalha3893/CY-CHATS/security/advisories/new) rather than opening a public issue. Responsible disclosure is welcome; prototype status is stated up front.
- **Audits:** none yet. Do not treat this as a substitute for a hardened, audited messenger until one is complete.
- Security-review fixes already applied in this codebase: TOTP replay protection on key replacement, server-side password policy, CSP + security headers, rate limits on key operations, JWK validation, streaming request-size cap, Origin enforcement.

## Credits

Developed and maintained by **[muhammadtalha3893](https://github.com/muhammadtalha3893)** — the sole contributor.

## License

Released under the [MIT License](LICENSE) — Copyright (c) 2026 Muhammad Talha.
