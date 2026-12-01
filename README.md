# IRSCL - Cheque & Voucher Printer (Version 2.0)

A modern, high-precision cheque and voucher printing system built specifically for **IRSCL** (Zoho Books Organization ID: `851035268`).

---

## 🌟 Key Features

1. **Modern Clean Architecture:**
   - Modular frontend and backend: `public/` (UI, styles, presets), `api/` (Zoho Books sync & OAuth), and `lib/` (Zoho client, number-to-words engine).
   - Zero external npm production dependencies — runs natively on Node.js 20/22+.
   - Modern dark theme UI with live preview, bank calibration sliders, and instant printing.

2. **Sri Lanka Banking Calibration Standards:**
   - Pre-calibrated bank profiles:
     - **Commercial Bank of Ceylon** (Calibrated for Canon rear tray & vertical feed)
     - **Nations Trust Bank (NTB)**
     - **Sampath Bank**
     - **Hatton National Bank (HNB)**
     - **Bank of Ceylon (BOC)**
     - **Seylan Bank**
   - Date formats:
     - `Skip [20]` (skips pre-printed `20` on modern cheques: `DD MM [20] YY`)
     - `Compact 6-box` (`DD MM YY`)
     - `Full 8-box` (`DD MM YYYY`)
   - Parallel crossing lines (**"A/C PAYEE ONLY"**).
   - Bearer strike (**"OR BEARER"** line strike).
   - Authorised signatory line.

3. **Smart Text Casing & Formatting:**
   - **Payee Name:** Automatically preserves original vendor casing and abbreviations (`Pvt Ltd`, initials).
   - **Amount in Words:** Auto-generated in Title Case with currency formatting (`One Hundred And Thirty Five Thousand And Cents Zero Only`).

4. **Dual Feed & Orientation Control:**
   - **270° Canon Rear Tray Feed (Default):** Cheque fed narrow-edge first into rear tray.
   - **0° Horizontal / Landscape Feed:** Standard landscape bottom-tray feed.
   - **90° Vertical & 180° Inverted Feed.**
   - Live visual indicator and 1-click **Rotate Orientation** cycle button.
   - Whole Cheque Shift nudging (`▲ Top`, `▼ Down`, `◄ Left`, `► Right`) in 1mm increments.

5. **Direct Zoho Books Integration:**
   - 1-click **Recent Payments**: Fetches recent vendor payments directly from Zoho Books.
   - **Auto-Fill & Print**: Automatically loads Payee, Amount, converts to Words, formats Date, and updates the cheque canvas.
   - Automatically enables cheque crossing only when the Zoho payment has **A/C Payee** selected.

## PIN Authentication

The application requires a 16-digit PIN before loading payment details, accessing settings, or printing. Configure `CHEQUE_PIN` and a separate random `CHEQUE_SESSION_SECRET` in the ignored local `.env` file. The PIN is validated by the backend and is never included in the frontend.

Authentication sessions expire exactly two hours after sign-in and are not extended by activity. The backend protects Zoho payment data and the preset read/write APIs; the browser also verifies the session before printing and returns to the PIN screen on logout or expiry.

Entering Settings Edit Mode requires fresh verification with the same PIN, even during an active application session. A signed settings grant is held only in page memory and checked by the backend preset-write API; leaving Edit Mode clears it from the browser.

For Vercel, set `CHEQUE_PIN` (exactly 16 digits) and a random `CHEQUE_SESSION_SECRET` (at least 32 bytes) in **Project Settings → Environment Variables → Production**, then redeploy. Keep the existing Zoho variables configured as before. No Redis, Upstash, or external session store is required.

Sessions are stateless and expire exactly two hours after issue. Without shared storage, global failed-PIN lockout and immediate server-side revocation cannot be guaranteed. Logout clears the browser cookie; a copied signed session or settings token can remain usable until its signed expiration.

---

