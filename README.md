# Chayas

Chayas is an India-market analysis and paper-trading workspace backed by Upstox market data. It supports Firebase sign-in/sign-up with Google or mobile SMS verification, Upstox OAuth, live quotes and ticks, historical candles, option-chain responses, and paper-only position simulation. It does not submit broker orders or generate sample prices.

## Application name and URL

- Display name: **Chayas**
- Application/Cloud Run base name: `chayas`
- GitHub repository: `chayavenki/Chayas`
- Requested AI Studio URL: `https://chayas.ai.studio/`

The free `.ai.studio` subdomain is assigned from the app's Google AI Studio **Publish** panel and is first-come, first-served. Claim `chayas` there and publish the app to activate the requested URL. Until then, use the generated Cloud Run URL. Set `APP_BASE_URL` and `UPSTOX_REDIRECT_URI` to the final public origin.

## Firebase setup

Use one Firebase project linked to the Google Cloud project that will host the application.

1. Register a Firebase web app and copy its API key, auth domain, project ID, app ID, and (if shown) messaging sender ID into the matching fields in `.env`.
2. In Firebase Authentication, enable **Google** and **Phone** providers. Add `localhost` and the final hosted domain to the authorized domains. Google sign-in also requires completing the provider's OAuth consent configuration.
3. Configure Phone Authentication quotas and billing as required by Firebase. Use Firebase test phone numbers during development; real SMS can incur charges and is quota-limited.
4. Create a Firestore Native database in a region close to Cloud Run. Keep client Firestore rules closed to direct access; the server verifies Firebase ID tokens and only reads/writes under a hash of the authenticated user's ID. Firestore stores per-account model checkpoints, up to 512 recent labeled feature examples per instrument, and paper-trading state with active positions, daily realized loss, and retained closed-trade history. Active paper positions and daily realized loss reset on the next India calendar day; closed-trade reports remain available for historical analysis.
5. Local Firestore access uses Application Default Credentials. Sign in with `gcloud auth application-default login`, or configure an approved local service-account credential without committing it.

The Firebase web API key is public configuration, not an authorization secret. Keep `APP_SESSION_SECRET`, Twilio/Resend API credentials, the daily-job secret, Upstox client credentials, and Google service-account credentials private.

## Approved access, OTPs, and PIN

- Google and Firebase-verified phone sign-ins are accepted only for the static administrator identity or a user record with `status: approved` in the server-only `appUsers` Firestore collection. New registrations are stored as pending; only the administrator can approve or deny them from **Home → Access requests**.
- The administrator account is recognized from the verified email or verified Firebase phone claim configured in `server/authPolicy.js`. Use Google sign-in with the configured admin email or verify the configured admin phone through Firebase.
- Registration requires a name and a verified phone. Email is optional; when supplied, a 6-digit email OTP is sent through Resend and must be verified before an administrator can approve the request. Configure `RESEND_API_KEY` and a verified `RESEND_FROM_EMAIL`.
- Registration phone verification uses Firebase Phone Authentication and its reCAPTCHA/quota controls. Requested login tokens and the daily 8 AM IST login code are 4 digits and sent with Twilio; configure `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER`. Login codes are rate-limited, hashed at rest, and expire no later than midnight IST (request codes expire after 10 minutes).
- To send the daily token, create a Cloud Scheduler HTTP job for `POST https://YOUR_SERVICE_URL/api/internal/daily-login-codes`, schedule `0 8 * * *` in the `Asia/Kolkata` timezone, and set the `X-Pulse-Daily-Token-Secret` header to the same value as `DAILY_TOKEN_JOB_SECRET` in Secret Manager. Configure this header through a secrets-aware administrative workflow; do not put the value in shell history or source control. The route sends one code to each approved account with a valid phone number. SMS-provider charges apply.
- Every app sign-in requires a primary factor (Google or a 4-digit SMS/daily token) followed by the user's 6-digit PIN. Accounts without a saved PIN set one during their first approved sign-in; existing PINs persist until changed, and only a scrypt hash is stored. PIN-only login is disabled. Server sessions remain active until the applicable MCX evening close in IST (11:30 PM during US standard time or 11:55 PM during US daylight-saving time), then expire once for the trading day. Firebase ID tokens are verified at sign-in; the signed HttpOnly app session cookie governs the session deadline.
- Google sign-in for a registered account is associated with its approved record only when Google supplies a verified matching email. Admin approval and every protected API request are enforced by the server, not just by the login screen.

## Run locally

Requirements: Node.js 22+, a Firebase project configured as above, Resend/Twilio credentials for email/requested/daily OTP delivery, and an Upstox developer application for authenticated market data.

1. Copy `.env.example` to `.env`.
2. Set `APP_SESSION_SECRET` to a random value of at least 32 characters. Generate one locally with:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
   ```

3. Set `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, and `FIREBASE_APP_ID`. Configure the Upstox app's exact redirect URI as `http://localhost:5173/api/auth/callback`, then set `UPSTOX_CLIENT_ID`, `UPSTOX_CLIENT_SECRET`, and `UPSTOX_REDIRECT_URI`.
4. Install and start:

   ```powershell
   npm install
   npm run dev
   ```

5. Open `http://localhost:5173`, register with a name and verified mobile number, and wait for administrator approval. Configure the admin's Firebase email/phone before approving users. Then sign in with Google, a requested/daily token, or a same-day PIN and use **Connect Upstox**. The Vite server binds to `0.0.0.0`; its startup output includes LAN addresses. To open it from another device, use the PC's LAN IP and port `5173`, allow Node.js through Windows Firewall if prompted, and add that origin to Firebase authorized domains and the Upstox OAuth callback configuration.

The backend listens on port `8787`; Vite proxies `/api` and `/ws` to it. Do not expose port `8787` directly to the internet.

## Deploy to Google Cloud Run

Cloud Run, Cloud Build, Secret Manager, Firestore, and SMS are not guaranteed to be free. Review current GCP/Firebase pricing and configure billing alerts before deployment. Cloud Run is capped at one instance to avoid opening multiple Upstox streams.

1. Install/configure `gcloud`, select a billing-enabled Firebase project, and enable the required APIs:

   ```powershell
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com firestore.googleapis.com cloudscheduler.googleapis.com iamcredentials.googleapis.com --project YOUR_GCP_PROJECT_ID
   ```

2. If the project does not already have a Firestore database, create one in a region near Cloud Run:

   ```powershell
   gcloud firestore databases create --database="(default)" --location=asia-south1 --type=firestore-native --project YOUR_GCP_PROJECT_ID
   ```

3. Configure the Cloud Run service identity with the Firestore data-access role (`roles/datastore.user`). In Firebase Authentication, enable Google and Phone and add the eventual Cloud Run domain to the authorized domains.
4. Create Secret Manager secrets for `APP_SESSION_SECRET`, `DAILY_TOKEN_JOB_SECRET`, `TWILIO_AUTH_TOKEN`, and `RESEND_API_KEY`, and (when Upstox is configured) `UPSTOX_CLIENT_ID` and `UPSTOX_CLIENT_SECRET`. Set non-secret provider identifiers/sender values such as `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, and `RESEND_FROM_EMAIL` as server environment variables. Set `FIREBASE_SERVICE_ACCOUNT_ID` to the Cloud Run service identity email so Firebase Admin can sign custom login tokens with IAM. If signing reports a permission error, grant that identity `roles/iam.serviceAccountTokenCreator` on itself. Grant the Cloud Run service identity access to all referenced secrets. Do not put credentials in the container image or frontend.
5. Deploy from this directory. Replace the Firebase values with the Firebase web app configuration:

   ```powershell
   gcloud run deploy chayas `
     --source . `
     --project YOUR_GCP_PROJECT_ID `
     --region asia-south1 `
     --allow-unauthenticated `
     --max-instances 1 `
     --timeout 3600 `
     --port 8080 `
     --service-account YOUR_RUNTIME_SERVICE_ACCOUNT `
     --set-env-vars NODE_ENV=production,FIREBASE_PROJECT_ID=YOUR_GCP_PROJECT_ID,FIREBASE_API_KEY=YOUR_FIREBASE_WEB_API_KEY,FIREBASE_AUTH_DOMAIN=YOUR_FIREBASE_AUTH_DOMAIN,FIREBASE_APP_ID=YOUR_FIREBASE_APP_ID,FIREBASE_SERVICE_ACCOUNT_ID=YOUR_RUNTIME_SERVICE_ACCOUNT,TWILIO_ACCOUNT_SID=YOUR_TWILIO_ACCOUNT_SID,TWILIO_FROM_NUMBER=YOUR_TWILIO_FROM_NUMBER,RESEND_FROM_EMAIL=YOUR_VERIFIED_SENDER `
     --set-secrets APP_SESSION_SECRET=pulseoptimus-prime-session-secret:latest,DAILY_TOKEN_JOB_SECRET=pulseoptimus-daily-token-job-secret:latest,TWILIO_AUTH_TOKEN=twilio-auth-token:latest,RESEND_API_KEY=resend-api-key:latest
   ```

   `FIREBASE_MESSAGING_SENDER_ID` is optional. Add the Upstox secrets with `--set-secrets` when configured. Public Cloud Run ingress is required for browser access and OAuth; the app still requires a Firebase-authenticated user.
6. Get the Cloud Run service origin:

   ```powershell
   gcloud run services describe chayas --project YOUR_GCP_PROJECT_ID --region asia-south1 --format="value(status.url)"
   ```

   Update `APP_BASE_URL` to that origin and set `UPSTOX_REDIRECT_URI` to `<origin>/api/auth/callback` after registering the exact URI in the Upstox developer console. Add the final origin to Firebase's authorized domains, then update the service:

   ```powershell
   gcloud run services update chayas `
     --project YOUR_GCP_PROJECT_ID `
     --region asia-south1 `
     --update-env-vars APP_BASE_URL=https://YOUR_SERVICE_OR_CUSTOM_DOMAIN,UPSTOX_REDIRECT_URI=https://YOUR_SERVICE_OR_CUSTOM_DOMAIN/api/auth/callback
   ```

   After claiming the `.ai.studio` subdomain in AI Studio, use that final origin instead.
7. Configure the Cloud Scheduler job described above and open the service URL to verify registration, email/SMS delivery, admin approval, Google sign-in, requested/daily token sign-in, same-day PIN, Firestore checkpoint loading, and Upstox OAuth separately. A configured Firebase project, OTP delivery providers, and Cloud Run identity are required; market data additionally requires valid Upstox credentials and permissions.

Cloud Run WebSockets reconnect when the 60-minute request limit is reached. Each approved app user can authorize their own Upstox account. The server keeps market-data streams and subscriptions isolated per app user; users still need their own valid Upstox authorization, and Upstox/API quotas and Cloud Run instance limits apply.

## Gemini market assistant

The Equity dashboard includes an optional Google Gemini assistant that explains the currently selected instrument's observed Upstox quote, recent candles, support/resistance measurements, and analysis-agent/model context. It is an explanatory tool only: it does not place broker orders or provide guaranteed predictions.

1. Create an API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
2. Add `GEMINI_API_KEY` to the server's `.env` file for local development, or store it in Google Secret Manager for Cloud Run.
3. Optionally set `GEMINI_MODEL` (defaults to `gemini-2.5-flash`).
4. Restart/redeploy the server. The browser calls the authenticated `/api/ai/gemini` endpoint; the key is never sent to the frontend.

Do not commit your real API key or paste it into source files, browser configuration, or chat. Gemini usage is subject to Google's model availability, quotas, and billing terms.

## Live analysis agents and model storage

- Independent trend, price-structure, volume, open-interest, neural/logistic-model, and data-quality agents consume the same observed market context on each incoming tick. A coordinator publishes partial findings as agents finish and reports disagreement rather than creating a guaranteed signal.
- The online neural network (4 inputs → 8 hidden units → 1 output) and logistic baseline learn only from live Upstox ticks, using short-window returns and realized tick volatility to estimate five-second direction. They require 100 matured labels before displaying probabilities.
- A Firestore checkpoint is saved per Firebase user and instrument after 25 additional labels and on sign-out. It includes model parameters, rolling scores, and at most 512 recent labeled feature examples. Persistent writes require Firestore and Cloud Run/local credentials.
- This is online fitting, not an out-of-sample backtest. The models exclude fees and slippage and do not submit orders or override paper-trading risk gates.
- Market structure, OI, Greeks, volume, and option-chain details appear only when the corresponding Upstox endpoints supply those values. Unsupported social/news sentiment and index constituent weights are not fabricated.
- Paper positions and risk inputs remain browser-local. There is no live order API in this build. No accuracy, return, or target hit rate is guaranteed.


## Automated GitHub Actions deployment

The workflow at `.github/workflows/deploy-cloud-run.yml` deploys on pushes to `main` and can also be started manually from the repository's **Actions** tab. It uses GitHub OIDC with Google Workload Identity Federation; do not create or upload a service-account JSON key.

For project `chayas-518219`, configure the following in **GitHub → Settings → Secrets and variables → Actions**:

Repository variables:
- `GCP_PROJECT_ID` = `chayas-518219`
- `FIREBASE_PROJECT_ID` = `chayas-518219` (if this is the same Firebase project)
- `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_APP_ID` = the Firebase web app's public configuration
- `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, `RESEND_FROM_EMAIL` = configured provider identifiers/sender

Repository secrets:
- `GCP_WORKLOAD_IDENTITY_PROVIDER` = full Workload Identity Provider resource name
- `GCP_DEPLOY_SERVICE_ACCOUNT` = email of the deployer service account
- `GCP_RUNTIME_SERVICE_ACCOUNT` = email of the Cloud Run runtime service account

In Google Cloud Console, select project `chayas-518219`, enable Cloud Run, Cloud Build, Artifact Registry, Secret Manager, IAM Service Account Credentials, and Firestore APIs. Create a Workload Identity Pool and OIDC provider for GitHub Actions. Restrict the provider's attribute condition to this exact repository, `chayavenki/Chayas`, and map the GitHub repository attribute. Allow that repository's GitHub Actions identity to impersonate the deployer service account with `roles/iam.workloadIdentityUser`. Give the deployer service account the Cloud Run deployment permissions, Cloud Build permissions, Artifact Registry permissions, and `roles/iam.serviceAccountUser` on the runtime service account. Avoid granting project Owner.

Create a dedicated runtime service account and grant it `roles/datastore.user`, access to each referenced Secret Manager secret, and (for Firebase Admin custom-token signing) `roles/iam.serviceAccountTokenCreator` on itself. Create the Secret Manager secrets named `pulseoptimus-prime-session-secret`, `pulseoptimus-daily-token-job-secret`, `twilio-auth-token`, and `resend-api-key` and add their values through the Google Cloud Console's secret-value interface. Add `gemini-api-key` and Upstox client secrets if those features are required; the workflow can be extended to mount those optional secrets once their names and intended configuration are confirmed.

After all GitHub variables/secrets, IAM bindings, APIs, Firestore database, and Secret Manager values are in place, merge the deployment workflow PR. A push to `main` will start the deployment. The first deployment may need additional Cloud Build service-agent permissions depending on the project's existing setup. Check the Actions run log and Cloud Run service details for the actual deployment URL and status. This workflow does not claim the `.ai.studio` custom URL; that domain must be separately claimed/configured in Google AI Studio or mapped as a Cloud Run custom domain.

## Public market-data providers

Chayas is being extended to support public market-data APIs that do not require a user's personal brokerage OAuth session. This does not mean all data is free or unrestricted: daily historical data, delayed snapshots, real-time quotes, options-chain/OI, and market depth have different availability and licensing terms. See [Public market-data sources](docs/public-market-data.md) for the verified source comparison, capability rules, and rollout plan. Upstox remains the currently integrated authenticated market-data provider until another adapter is implemented and validated.
