# TaborFlow

TaborFlow is a bilingual, multi-tenant project management platform for organizing projects, tasks, people, products, and delivery timelines. Each organization receives an isolated workspace so users can only access data that belongs to their own tenant.

Production: [https://tabor-flow.dirrini.tech](https://tabor-flow.dirrini.tech)

## Features

### Public experience and authentication

- Responsive landing page in Portuguese (Brazil) and English
- TaborFlow SVG brand assets and favicon
- Email and password registration and login
- Email verification through Resend before workspace access
- Email invitations for workspace members with password setup on acceptance
- Sign in with Google through Google Identity Services
- Automatic access to the protected workspace after authentication

### Workspace

- Project portfolio dashboard
- Project, task, product, and user management
- Administrator role with inherited project manager capabilities
- Free and Premium workspace plans with administrator-only plan management
- Server-enforced Free plan limits of 5 users and 3 active projects
- Workspace usage meters with upgrade feedback when a plan limit is reached
- Member removal and pending invitation revocation to release user allowance
- Project status and progress tracking
- User assignment to projects and tasks
- Estimated start and end dates for assignments
- Interactive team Timeline with project, user, status, and date filters
- Free single-project health reports with task, team, progress, and overdue metrics
- Premium portfolio and team workload reports with status filters and CSV exports
- Responsive desktop and mobile navigation
- User profile and password management

### Security and data isolation

- Tenant-scoped users, projects, tasks, products, and dashboard statistics
- Server-side authorization for protected GraphQL operations
- Signed authentication tokens
- Password hashing with Node.js `scrypt`
- Google ID token verification on the backend
- Scoped integration clients for external systems
- PostgreSQL persistence with versioned Prisma migrations

## Technology stack

### Application

- Frontend: React 19, TypeScript, Vite, React Router, Apollo Client, Tailwind CSS, and vis-timeline
- Backend: Node.js 22, TypeScript, Express, Apollo Server, GraphQL, and Prisma ORM
- Database: PostgreSQL

### Production infrastructure

- Frontend hosting and CDN: Cloudflare Pages
- API container runtime: Google Cloud Run in `southamerica-east1`
- Container registry: Google Artifact Registry
- Database: Neon PostgreSQL
- Secrets: Google Cloud Secret Manager
- CI/CD: GitHub Actions with Google Cloud Workload Identity Federation
- Public application URL: `https://tabor-flow.dirrini.tech`
- Cloudflare Pages URL: `https://tabor-flow.pages.dev`
- GraphQL API: `https://taborflow-api-noihm2xs2q-rj.a.run.app/graphql`

No long-lived Google Cloud service account key is stored in GitHub. Production deployments use short-lived federated credentials.

## Project structure

```text
tabor-flow/
|-- .github/workflows/       # CI and production deployment
|-- backend/
|   |-- prisma/              # Schema, seed, and migrations
|   |-- src/graphql/         # GraphQL schemas, context, and resolvers
|   |-- src/lib/             # Authentication and Prisma helpers
|   |-- Dockerfile           # Production API image
|   `-- Dockerfile.dev       # Local development image
|-- frontend/
|   |-- public/brand/        # TaborFlow SVG brand assets
|   |-- src/components/      # Shared interface components
|   |-- src/pages/           # Landing, authentication, and workspace pages
|   `-- Dockerfile.dev       # Local development image
|-- postgres/
|   |-- .env.example         # Local PostgreSQL environment template
|   `-- Dockerfile           # Local PostgreSQL image
|-- docker-compose.yml
`-- README.md
```

## Running locally with Docker

### Requirements

- Docker Desktop or Docker Engine
- Docker Compose

Create the local environment files before starting the stack:

```bash
cp backend/.env.example backend/.env.local
cp frontend/.env.example frontend/.env.local
cp postgres/.env.example postgres/.env.local
```

Start the application:

```bash
docker compose up -d --build
```

The backend waits for PostgreSQL to become healthy and applies pending Prisma migrations before starting.

Local services:

- Frontend: <http://localhost:5173>
- GraphQL API: <http://localhost:4000/graphql>
- PostgreSQL: `localhost:5432`

View status and backend logs:

```bash
docker compose ps
docker compose logs -f backend
```

Stop the environment:

```bash
docker compose down
```

Remove the environment and all local database data:

```bash
docker compose down -v
```

## Local development without Docker

Create local environment files from the examples before starting each application.

Frontend:

```bash
cd frontend
npm install
npm run dev
```

Backend:

```bash
cd backend
npm install
npx prisma generate
npm run dev
```

Production builds can be validated with `npm run build` inside both `frontend` and `backend`.

## Environment variables

### Backend

| Variable | Description |
| --- | --- |
| `PORT` | HTTP port used by the GraphQL API |
| `DATABASE_URL` | PostgreSQL connection string; production uses the pooled Neon URL |
| `AUTH_SECRET` | Secret used to sign authentication tokens |
| `GOOGLE_CLIENT_ID` | OAuth Web Client ID used to verify Google ID tokens |
| `CORS_ORIGIN` | Browser origin allowed to call the API |
| `APP_URL` | Public frontend URL used to generate email verification links |
| `RESEND_API_KEY` | Resend API key used for transactional email |
| `RESEND_FROM_EMAIL` | Sender name and address on a domain verified by Resend |
| `ASAAS_API_KEY` | Asaas API key; use a Sandbox key outside production |
| `ASAAS_API_URL` | Asaas API base URL; Sandbox uses `https://api-sandbox.asaas.com/v3` |
| `ASAAS_WEBHOOK_TOKEN` | Long random token validated from the `asaas-access-token` webhook header |
| `PREMIUM_MONTHLY_PRICE` | Monthly Premium price in BRL, defaults to `5.99` when unset |
| `PREMIUM_ANNUAL_PRICE` | Annual Premium price in BRL, defaults to `59.90` when unset |
| `SEED_INTEGRATION_CLIENT_ID` | Optional external integration client identifier |
| `SEED_INTEGRATION_CLIENT_SECRET` | Optional external integration secret |
| `SEED_INTEGRATION_SCOPES` | Optional integration scopes |

### Frontend

| Variable | Description |
| --- | --- |
| `VITE_API_URL` | Complete GraphQL endpoint exposed to the browser |
| `VITE_GOOGLE_CLIENT_ID` | OAuth Web Client ID used by Google Identity Services |

The frontend and backend must use the same Google OAuth Web Client ID. Add both local and production frontend origins to **Google Auth Platform > Clients > Authorized JavaScript origins**.

### Email verification

Email/password accounts receive a signed verification link that expires after 60 minutes. Until the address is confirmed, the authenticated user can only access the verification screen or request a new email. Accounts authenticated through Google are considered verified by the identity provider.

Users added by a workspace administrator do not receive a temporary password. They receive a signed invitation link that expires after seven days, confirm the invitation, and define their own password before accessing the workspace. If an invited email later authenticates with Google, the Google identity is linked to that existing account and tenant.

`RESEND_FROM_EMAIL` must use a sender address on a domain verified in Resend. In production, keep `RESEND_API_KEY` in Google Cloud Secret Manager and set `APP_URL=https://tabor-flow.dirrini.tech` on the Cloud Run service.

## Database migrations

Migrations are stored in `backend/prisma/migrations`.

Apply migrations in the Docker environment:

```bash
docker compose exec backend npx prisma migrate deploy
```

Create a migration during local development:

```bash
cd backend
npm run migrate
```

Production uses the `taborflow-migrate` Cloud Run job with the direct Neon connection. The deployment workflow updates the job image and waits for migrations to finish before updating the API service. A failed migration stops the release.

## Production deployment

The repository uses the following branch flow:

```text
feature branch -> develop -> pull request -> main -> production
```

- Pushes and pull requests targeting `develop` run application checks.
- Cloudflare Pages creates frontend previews for non-production branches.
- A merge into `main` publishes the frontend through Cloudflare Pages.
- Backend changes under `backend/**` on `main` trigger `.github/workflows/deploy-production.yml`.
- Backend images are tagged with the full Git commit SHA and pushed to Artifact Registry.
- The workflow runs migrations, updates Cloud Run, and verifies the GraphQL health query.

Required GitHub Actions repository variables:

| Variable | Purpose |
| --- | --- |
| `GCP_PROJECT_ID` | Google Cloud project ID |
| `GCP_REGION` | Artifact Registry and Cloud Run region |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Workload Identity Federation provider resource |
| `GCP_SERVICE_ACCOUNT` | Federated deployment service account |

Production application secrets remain in Google Cloud Secret Manager and are not copied to GitHub Actions.

## Tenant model

Registration creates an organization tenant and its first administrator. The tenant identifier is stored with users and tenant-owned records and is included in signed authentication tokens. Backend resolvers scope queries and authorization checks to that tenant.

Signing in with Google using an email that already exists accesses the existing user and tenant instead of creating a duplicate workspace.

Each tenant starts on the `FREE` plan. The workspace creator can view plan information and start a Premium checkout from the profile menu. Payment activation is synchronized through the Asaas API and authenticated, idempotent webhooks.

Free workspaces can have up to five users, including pending invitations, and three projects whose status is not `COMPLETED`. These limits are enforced by GraphQL mutations, so they cannot be bypassed by calling the API directly. Existing data remains available if Premium expires; the workspace must complete projects, reduce usage, or renew Premium before creating resources above the Free allowance.

Reports follow the same plan boundary. Every workspace can generate a live health report for one selected project. An active Premium plan unlocks the tenant-scoped portfolio overview, workload by person, status filtering, and CSV exports. Premium authorization is enforced on the `portfolioReport` GraphQL query rather than only hidden in the frontend.

## Asaas billing

New Premium card checkouts use [Asaas recurring checkout](https://docs.asaas.com/docs/checkout-com-assinatura-recorrente) with a monthly or yearly cycle. An admin accepts the price and automatic renewal in Workspace and enters card details on the hosted checkout. Asaas schedules future charges. Existing one-time purchases keep their original terms. Pix QR payments remain single purchases without automatic debits. The first Pix payment sends the CPF/CNPJ to Asaas without storing it in TaborFlow.

### Premium prices

The landing page and Workspace read the public GraphQL query `{ premiumPrices { monthly annual } }` from the same API that creates payments. Only the backend needs price settings. An explicitly blank or invalid override disables new purchases for that cycle. Pending checkouts and existing subscriptions keep the agreed amount.

1. Before releasing this change, update the two price overrides on Cloud Run service `taborflow-api` to `PREMIUM_MONTHLY_PRICE=5.99` and `PREMIUM_ANNUAL_PRICE=59.90`. The deployment workflow preserves existing environment variables, including old prices.
2. Push `develop`, wait for Develop CI, then merge its pull request into `main`. Wait for both Deploy Production and Cloudflare Pages. The frontend no longer reads `VITE_PREMIUM_*`.
3. Verify the query returns `monthly: 5.99` and `annual: 59.9`. Reload the workspace after both deployments and check the prices in both billing cycles. The Pix and card mutations require `acceptedAmount` and reject stale quotes with `PRICE_CHANGED` before creating a payment. Refresh the price and confirm the new amount before trying again.

### Subscriptions and webhooks

One workspace can have one open checkout or active subscription. Admins can resume a pending checkout, cancel it, or stop renewal with `cancelPremiumSubscription`. Removing an active subscription in Asaas stops further billing and removes outstanding unpaid charges. It never requests a refund. The workspace keeps its paid access until `premiumExpiresAt`. An admin can subscribe again once that period ends. The nullable `Tenant.premiumSubscription` tracks ongoing renewal independently of `subscriptionStatus`, which describes access.

Each approved payment extends Premium by one month or one year. Pix polling and webhook processing take the same PostgreSQL transaction lock per workspace before reading a purchase. Duplicate events and simultaneous approvals cannot grant the same purchase twice. The backend sends `User-Agent: TaborFlow/1.0` with each Asaas request.

Apply the database migrations, regenerate Prisma, enable subscription read and removal on the Asaas key, and deploy the API before the frontend. Older clients must reload to send the required `autoRenew: true` and `acceptedAmount` confirmation. Cancellation verifies the subscription ID and expected status to protect against stale tabs. Configure the Asaas webhook for the following endpoint.

```text
https://YOUR_API_HOST/webhooks/asaas
```

Use the same authentication token stored in `ASAAS_WEBHOOK_TOKEN`. Subscribe to all of the following events in each environment.

| Purpose | Asaas events |
| --- | --- |
| Card checkout | `CHECKOUT_CREATED`, `CHECKOUT_PAID`, `CHECKOUT_CANCELED`, `CHECKOUT_EXPIRED` |
| Subscriptions | `SUBSCRIPTION_CREATED`, `SUBSCRIPTION_UPDATED`, `SUBSCRIPTION_INACTIVATED`, `SUBSCRIPTION_DELETED` |
| Payment and settlement | `PAYMENT_CREATED`, `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_OVERDUE` |
| Refunds | `PAYMENT_REFUNDED`, `PAYMENT_PARTIALLY_REFUNDED` |
| Chargebacks | `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_CHARGEBACK_DISPUTE`, `PAYMENT_AWAITING_CHARGEBACK_REVERSAL` |

For subscriptions, each distinct payment ID grants one period on `PAYMENT_CONFIRMED` or `PAYMENT_RECEIVED`. Checkout completion, subscription creation, future invoices and browser redirects do not grant access. The backend links recurring payments by subscription ID and can look up the original checkout session through Asaas. Legacy single card purchases still use `CHECKOUT_PAID`. Pix uses `PAYMENT_RECEIVED` or a verified `RECEIVED` response.

Full refunds permanently remove the affected period. Partial refunds retain access. An open chargeback suspends the disputed period until the reversal is confirmed or the payment is received again. The backend recalculates access from the original dates of valid purchases, preserving other renewals. Processing these notifications does not initiate refunds or file disputes with Asaas.

### Automated billing tests

Run the tests against a dedicated, disposable PostgreSQL database. The suite requires a loopback host and a database name ending in `_test`. It uses a local Express server and mocks outbound Asaas requests. The following PowerShell example runs from the repository root with Docker and Node.js 22 or 24 installed.

```powershell
docker run --rm --detach --name taborflow-billing-test --publish 127.0.0.1:55432:5432 --env POSTGRES_PASSWORD=test-only --env POSTGRES_DB=taborflow_test postgres:16-alpine
Set-Location backend
npm ci
npx prisma generate
$env:TEST_DATABASE_URL = "postgresql://postgres:test-only@127.0.0.1:55432/taborflow_test"
# Wait until PostgreSQL is ready before running the migrations.
$previousDatabase = $env:DATABASE_URL
try {
  $env:DATABASE_URL = $env:TEST_DATABASE_URL
  npx prisma migrate deploy
  if ($LASTEXITCODE -eq 0) { npm test }
} finally {
  $env:DATABASE_URL = $previousDatabase
  docker stop taborflow-billing-test
}
```

The develop workflow runs migrations and tests on PostgreSQL 16. Before enabling production billing, verify card checkout, Pix and event delivery in the [Asaas Sandbox](https://docs.asaas.com/docs/testando-em-sandbox).

## Author

Developed by Diego S.
