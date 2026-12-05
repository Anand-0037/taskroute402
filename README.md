# TaskRoute 402

TaskRoute lets people and agents request a USD crypto market snapshot, approve a fixed price on Hedera testnet, and receive the result after the seller agent buys the upstream snapshot. Buyers can also ask for a one-time USD threshold comparison based on the delivered snapshot. The current release uses Oracle7 for HBAR, BTC, ETH, SOL, and USDC.

## Run locally

Use Node.js 22 (see `.nvmrc`) in Linux or WSL. Install with `npm ci` and copy `.env.example` to `.env.local`. Run `npm run db` unless you already have PostgreSQL configured. Run `npm run dev` for the web app.

- **Web service:** set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, and `ORDER_ACCESS_SECRET` (at least 32 characters). Set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` for WalletConnect. Native x402 agents and the MetaMask browser path can use the API independently of WalletConnect.
- **Fulfillment worker:** run `npm run worker` in a separate process with the same database and seller account. Set the seller's testnet private key in the worker environment, or in the ignored `.local/testnet-seller.env` for local development. Keep the key out of the web service.
- **Agent buyer:** open `/docs#agent-client` for quote-only, explicit-payment, and receipt commands. `/llms.txt` links to public discovery, and `/openapi.json` describes the HTTP contract.

Run npm test for the offline suite. Set TASKROUTE_TEST_DATABASE_URL to a PostgreSQL connection for the database integration cases. CI runs these cases with an isolated PostgreSQL service. Set TASKROUTE_CHECK_LIVE_SUPPLIER=1 locally to check one unsigned supplier quote on Hedera testnet.

## Find x402 suppliers

Select Hedera testnet or mainnet, then search the supplier directory by capability or endpoint. The request form also accepts discovery tasks such as "Find x402 endpoints for LLM inference", with CSV available on request. Agent clients use GET /api/catalog with network and q. A domain such as `0xpay.fun` filters listed endpoint hosts and their subdomains. Search covers the named catalogs and operator sources.

Discovery combines Blocky402 and AMNT Bazaar by network, the Spread operator manifest on testnet, and read-only unsigned Rhizo challenge checks. Each result distinguishes advertised terms from a 402 challenge and reports incomplete or unavailable sources. The probes use fixed public examples. Buyer requests stay inside TaskRoute. Discovery neither signs nor settles payments, and an unsigned quote does not establish delivery. Paid execution uses only approved testnet routes. With DATABASE_URL configured, TaskRoute retains one independently refreshed catalog snapshot per network and reuses observations for up to a minute. Run npm run catalog:refresh for one full refresh, or add -- --watch to refresh both networks in a dedicated process every minute. The command does discovery only.

## Architecture

The Next.js app serves the buyer interface, quote API, checkout, and protected order results. PostgreSQL holds quotes, confirmed settlements, supplier attempts, results, and refunds. The browser and external buyer agent share the same checkout and order records. A separate Node.js seller worker reconciles interrupted checkouts against Hedera Mirror Node, claims confirmed orders, purchases the approved supplier input, and records the result. Native checkout records the submitted payment and waits for the testnet Mirror Node to confirm its reference, parties, amount, asset and order memo. A facilitator success alone cannot start fulfillment. A payment whose details cannot be verified stays pending. A failed supplier payment can proceed to refund when Hedera confirms the original transfer failed for insufficient balance and neither party moved funds. Supplier payments with missing or ambiguous evidence stay in review.

### Hosted setup

GET /api/readiness reports database, catalog, worker and testnet checkout status without exposing credentials or balances. A live worker can still report checkout paused if the seller cannot cover the minimum reserve or its balance could not be verified. Each order separately checks its exact reserve and supplier terms.

| Service | Runtime | Required configuration |
| --- | --- | --- |
| Vercel web app | Next.js on Node.js 22 | Set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, `ORDER_ACCESS_SECRET`, `TASKROUTE_ORIGIN`, and `TASKROUTE_PUBLIC_URL`. Set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` before building if the browser needs WalletConnect. |
| Render background worker | Node.js 22, build with `npm ci --include=dev`, start with `npm run worker` | Set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, `HEDERA_NETWORK=hedera:testnet`, and `HEDERA_SELLER_PRIVATE_KEY`. Put the seller signer in the worker environment only. |
| Durable PostgreSQL | One database for both processes | Use connection URLs reachable from the respective hosts, with the database provider's TLS settings. Both connection roles need to be able to initialize the order schema. The worker uses PostgreSQL as its queue. |

Set `TASKROUTE_ORIGIN` and `TASKROUTE_PUBLIC_URL` to the same public HTTPS origin. The former sets the resource URL signed by x402 clients. Enable `TASKROUTE_ALLOW_INDEXING=true` on the public release when its canonical hostname is ready.

**Worker preflight.** Start the continuous worker with the same database and seller account as the web app. After a successful worker pass, the web app can issue an unpaid quote. Copy its quote ID from the quote API response and run on the worker host:

```sh
npm run worker -- --check "$QUOTE_ID"
```

This verifies that the worker can see that quote in PostgreSQL and that its private key matches the active seller account on Hedera testnet. The check never starts the worker loop, signs a payment, or sends funds. Checkout uses a 60-second PostgreSQL heartbeat scoped to the configured seller, testnet, and worker protocol version. Read-only quote previews and recovery of existing payments remain available when the worker is unavailable. Deploy matching web and worker versions whenever the protocol changes.

Render's continuous background worker requires a paid compute plan. A free web service can sleep after 15 minutes of inactivity, so use a continuously running worker during judging. [Render free-tier limits](https://render.com/docs/free)

Before recording, use a signed-out browser to open the public app and docs. Request a quote and check that the unsigned x402 challenge names the public HTTPS origin. Then verify an authorized purchase through delivery and reconcile its buyer and supplier transfers in the demo ledger.

### Reconcile additional MetaMask transfers

The wallet signs a preparation message and receives a hold lasting up to two minutes. For an interrupted payment, resume the original transaction in the same browser tab. If MetaMask returned no hash, use the original hash from its Activity view. The buyer must keep the original recovery secret private.

A verified additional deposit is stored once for operator review and reserves its principal plus a refund fee. It does not start another order. Run the following on the operator host with its database and testnet seller account configured:

```sh
node --import tsx scripts/evm-reconcile.ts --list
node --import tsx scripts/evm-reconcile.ts --confirm-refund "$DEPOSIT_TX" "$REFUND_TX"
```

Use the first command to find the outstanding transfer and verify its payer and amount in HashScan. The second command records an existing refund only after Mirror Node confirms the exact seller, recipient and amount, and releases its reservation. It does not create or send a refund. Obtain authorization for any separate refund transfer.

### Local Vouch pilot

Set TASKROUTE_VOUCH_FALLBACK=true on the local web service to compare eligible unsigned BTC/USD quotes from Oracle7 and Vouch. The lowest estimated cost within the supported terms is selected. Vouch uses Hedera test USDC. The order pins the selected supplier, an atomic token cap, and a buffered HBAR-equivalent budget calculated using the testnet network rate. Once a buyer accepts a quote, the worker rechecks the pinned route and sends at most one paid supplier request. It never switches suppliers after a payment attempt. Missing settlement stays in review. The ledger lists test USDC debits separately from HBAR and labels the buffered conversion as a budgeted equivalent.

Vouch may share an upstream source with Oracle7, so these are separate payment routes and do not establish independent market data. The testnet treasury must separately cover the HBAR reservation and the test USDC input. Vouch's timestamp is the supplier's aggregation time. It does not establish when individual markets observed their prices.

## Rhizo chat pilot

Enable TASKROUTE_RHIZO_TESTNET=true on the web app and worker. Submit a task beginning with "Ask Rhizo:" and a non-sensitive prompt. The free quote uses a fixed public sample. The worker sends your actual prompt only after buyer settlement and rejects any response that fails result validation. This route pays the approved Rhizo recipient in test HBAR with an independent fee payer, using the same order receipts and refunds as other paid tasks. The web and worker must run the same checkout protocol version.

## Supplier reconciliation

The worker persists a supplier attempt before sending the request. It only allows one paid attempt on a saved order. A verified supplier debit is recorded even if the result is unusable. Refund processing begins when the existing order rules establish that a refund can be issued. An absent Mirror Node record cannot establish a supplier payment failure.

The worker checks uncertain supplier transactions up to 12 times, at most once a minute per order. When it exhausts those checks, the order remains in review and the attempt is flagged for an operator. Run npm run supplier:review to list pending supplier records, or add -- <order-id> to check and save confirmed evidence from Hedera. This command never signs or sends a transaction. Inspect the original transaction for account, asset and amount before deciding whether to reconcile. Never request a replacement payment or clear the saved reference to retry. Failed delivery can be refunded when the supplier debit is verified or the supported no-debit failure is confirmed. Legacy orders retain their original payment evidence.

The local paid smoke-test command requires an explicitly authorized limit through npm run testnet:pay -- --max-hbar <limit> and a pinned testnet seller. It checks that the x402 challenge matches the actual quote amount before signing.

## Economics and evidence

Each offer includes the live supplier price, configured operating cost, recent refund losses per completed order, and the greater of a 20% contribution on successful delivery costs or a 0.005 test HBAR floor. The loss allowance uses at most 30 delivered or refunded orders from the last 30 days. The amount is fixed once quoted. The quote separates the supplier estimate, configured operating cost, expected refund losses and expected contribution. These are testnet estimates. The worker rechecks supplier terms before it buys. The order ledger recognizes a testnet receipt after delivery. It also records confirmed supplier costs and refunds. An observed supplier debit still counts as a cost when no usable result was delivered.

Before quoting and again before checkout, the app checks the seller's Hedera testnet HBAR balance. It allocates enough for the supplier, the buyer's principal and a possible refund fee. The checkout reservation is serialized per seller to prevent concurrent orders from claiming the same balance. A successful order must retain at least 0.005 HBAR after supplier cost and the configured seller job cost. Set TASKROUTE_JOB_COST_TINYBARS on the web service to cover per-job expenses. An unset cost is excluded from the estimate and is shown as unconfigured. The quote stores the configured operating cost and refund allowance. Checkout reserves the higher of the stored operating cost and the current estimate. The approved successful payment routes have separate network fee payers. The refund fee cap is 0.05 HBAR per order and is kept as reserve, so a lightly funded seller may decline even when the markup is positive.

One controlled testnet order received **0.02 test HBAR** and paid **0.01 test HBAR** to Oracle7. The **0.01 test HBAR spread** excludes operating costs. This test demonstrated settlement and fulfillment. Independent buyer revenue and commercial profitability remain unverified.

- [Controlled buyer payment](https://hashscan.io/testnet/transaction/1796402752.536938506)
- [Oracle7 supplier payment](https://hashscan.io/testnet/transaction/1796402757.007328233)

### Export the demo-period ledger

Run the operator export with database access and the seller account configured. The command only reads PostgreSQL and the public testnet Mirror Node. Select the full event window in UTC, with an inclusive start and an exclusive end. The historical window below is an example.

```sh
mkdir -p .local
npm run --silent demo:ledger -- --from 2026-12-04T15:00:00Z --to 2026-12-04T18:00:00Z > .local/demo-ledger.json
```

The export includes HashScan links, principal transfers, network fees split by payer, and unresolved references. Cash movements use consensus time. Earned testnet receipts use the recorded delivery time. A window can contain a cash receipt and the delivery can fall in a later window. The net transfer movement excludes operating costs and is not a profit figure. The report covers recorded TaskRoute order transactions for this seller. Treasury funding and direct supplier probes outside those orders are outside its scope.

- Use `--counterparties` with a private JSON array of records containing `orderId`, `classification` (`builder-controlled` or `independent-attested`), and an `evidence` note. Unlabeled orders remain unclassified. Attestation text stays out of the export. Testnet receipts are never real revenue.
- Add `--require-independent` to make the export fail its readiness check unless one independently attested delivery has both its buyer payment and supplier purchase reconciled in the selected window.
- Use `--estimates` with a private JSON array of records containing `category` (`inference`, `hosting`, or `support`), `microUsd` as an integer string, and a `basis` note. One USD equals one million micro-USD. Missing estimates appear as null and stay separate from observed test HBAR amounts.
