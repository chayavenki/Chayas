# PulseOptimus Prime

PulseOptimus Prime is an India-market analysis and paper-trading workspace backed by Upstox market data. It supports Firebase sign-in/sign-up with Google or mobile SMS verification, Upstox OAuth, live quotes and ticks, historical candles, option-chain responses, and paper-only position simulation. It does not submit broker orders or generate sample prices.

## Application name and URL

- Display name: **PulseOptimus Prime**
- Application/Cloud Run base name: `pulseoptimus-prime`
- GitHub repository: `chayavenki/Chayas`
- Requested hosted URL: `https://pulseoptimus-prime.ai.studio/`

The requested URL is controlled by its hosting provider and must be mapped to the deployed service there. Otherwise, use the generated Cloud Run URL. Set `APP_BASE_URL` and `UPSTOX_REDIRECT_URI` to the final public origin.

## Firebase setup

Use one Firebase project linked to the Google Cloud project that will host the application.

1. Register a Firebase web app and copy its API key, auth domain, project ID, app ID, and (if shown) messaging sender ID into the matching fields in `.env`.
2. In Firebase Authentication, enable **Google** and **Phone** providers. Add `localhost` and the final hosted domain to the authorized domains. Google sign-in also requires completing the provider's OAuth consent configuration.
3. Configure Phone Authentication quotas and billing as required by Firebase. Use Firebase test phone numbers during development; real SMS can incur charges and is quota-limited.
4. Create a Firestore Native database in a region close to Cloud Run. Keep client Firestore rules closed to direct access; the server verifies Firebase ID tokens and only reads/writes under a hash of the authenticated user's ID. Firestore stores per-account model checkpoints and up to 512 recent labeled feature examples per instrument.
5. Local Firestore access uses Application Default Credentials. Sign in with `gcloud auth application-default login`, or configure an approved local service-account credential without committing it.

The Firebase web API key is public configuration, not an authorization secret. Keep `APP_SESSION_SECRET`, Upstox client credentials, and Google service-account credentials private.

## Run locally

Requirements: Node.js 22+, a Firebase project configured as above, and an Upstox developer application for authenticated market data.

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

5. Open `http://localhost:5173` and create an account or sign in with Google or a verified mobile number. Then use **Connect Upstox**. The Vite server binds to `0.0.0.0`; its startup output includes LAN addresses. To open it from another device, use the PC's LAN IP and port `5173`, allow Node.js through Windows Firewall if prompted, and add that origin to Firebase authorized domains and the Upstox OAuth callback configuration.

The backend listens on port `8787`; Vite proxies `/api` and `/ws` to it. Do not expose port `8787` directly to the internet.

## Deploy to Google Cloud Run

Cloud Run, Cloud Build, Secret Manager, Firestore, and SMS are not guaranteed to be free. Review current GCP/Firebase pricing and configure billing alerts before deployment. Cloud Run is capped at one instance to avoid opening multiple Upstox streams.

1. Install/configure `gcloud`, select a billing-enabled Firebase project, and enable the required APIs:

   ```powershell
   gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com firestore.googleapis.com --project YOUR_GCP_PROJECT_ID
   ```

2. If the project does not already have a Firestore database, create one in a region near Cloud Run:

   ```powershell
   gcloud firestore databases create --database="(default)" --location=asia-south1 --type=firestore-native --project YOUR_GCP_PROJECT_ID
   ```

3. Configure the Cloud Run service identity with the Firestore data-access role (`roles/datastore.user`). In Firebase Authentication, enable Google and Phone and add the eventual Cloud Run domain to the authorized domains.
4. Create Secret Manager secrets for `APP_SESSION_SECRET` and, when Upstox is configured, `UPSTOX_CLIENT_ID` and `UPSTOX_CLIENT_SECRET`. Grant the Cloud Run service identity access to those secrets. Do not put credentials in the container image or frontend.
5. Deploy from this directory. Replace the Firebase values with the Firebase web app configuration:

   ```powershell
   gcloud run deploy pulseoptimus-prime `
     --source . `
     --project YOUR_GCP_PROJECT_ID `
     --region asia-south1 `
     --allow-unauthenticated `
     --max-instances 1 `
     --timeout 3600 `
     --port 8080 `
     --set-env-vars NODE_ENV=production,FIREBASE_PROJECT_ID=YOUR_GCP_PROJECT_ID,FIREBASE_API_KEY=YOUR_FIREBASE_WEB_API_KEY,FIREBASE_AUTH_DOMAIN=YOUR_FIREBASE_AUTH_DOMAIN,FIREBASE_APP_ID=YOUR_FIREBASE_APP_ID `
     --set-secrets APP_SESSION_SECRET=pulseoptimus-prime-session-secret:latest
   ```

   `FIREBASE_MESSAGING_SENDER_ID` is optional. Add the Upstox secrets with `--set-secrets` when configured. Public Cloud Run ingress is required for browser access and OAuth; the app still requires a Firebase-authenticated user.
6. Get the Cloud Run service origin:

   ```powershell
   gcloud run services describe pulseoptimus-prime --project YOUR_GCP_PROJECT_ID --region asia-south1 --format="value(status.url)"
   ```

   Update `APP_BASE_URL` to that origin and set `UPSTOX_REDIRECT_URI` to `<origin>/api/auth/callback` after registering the exact URI in the Upstox developer console. Add the final origin to Firebase's authorized domains, then update the service:

   ```powershell
   gcloud run services update pulseoptimus-prime `
     --project YOUR_GCP_PROJECT_ID `
     --region asia-south1 `
     --update-env-vars APP_BASE_URL=https://YOUR_SERVICE_OR_CUSTOM_DOMAIN,UPSTOX_REDIRECT_URI=https://YOUR_SERVICE_OR_CUSTOM_DOMAIN/api/auth/callback
   ```

   If mapping the requested `pulseoptimus-prime.ai.studio` host, use that final origin instead.
7. Open the service URL and verify Google and phone sign-in, Firestore checkpoint loading, and Upstox OAuth separately. A configured Firebase project and Cloud Run identity are required; market data additionally requires valid Upstox credentials and permissions.

Cloud Run WebSockets reconnect when the 60-minute request limit is reached. The current backend allows one Upstox streaming account per service instance; it is not a multi-broker-account market-data relay.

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
