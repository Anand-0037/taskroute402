# TaskRoute 402

TaskRoute is a subcontracting agent for people and independent agents. It quotes supported jobs at a fixed price on Hedera testnet, buys approved supplier inputs from its own account, and delivers the result with payment evidence. The conditional BTC/USD capability buys an Oracle7 confirmation only when a timestamped Kraken trade satisfies the buyer's rule. The directory and Hedera network-rate tools are free.

## Demo and testnet evidence

- [Open TaskRoute](https://taskroute402.0xpay.fun/) to preview a quote or search the supplier directory. [Checkout status](https://taskroute402.0xpay.fun/api/readiness) reports whether the public site can accept a testnet payment.
- In a controlled testnet order, TaskRoute [received 0.02 test HBAR](https://hashscan.io/testnet/transaction/1796402752.536938506) and [paid Oracle7 0.01 test HBAR](https://hashscan.io/testnet/transaction/1796402757.007328233) for the input. The 0.01 test HBAR spread excludes operating costs. The legacy order has no recorded delivery timestamp. The ledger verifies both transfers and leaves earned receipts for that period at zero. An independent paid order is still outstanding.

## Run locally

Use Node.js 22 (see `.nvmrc`) in Linux or WSL. Install with `npm ci` and copy `.env.example` to `.env.local`. Run `npm run db` unless you already have PostgreSQL configured. Run `npm run dev` for the web app.

- **Web service:** set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, and `ORDER_ACCESS_SECRET` (at least 32 characters). Set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` for WalletConnect. Native x402 agents and the MetaMask browser path can use the API independently of WalletConnect.
- **Fulfillment worker:** run `npm run worker` in a separate process with the same database and seller account. Set the seller's testnet private key in the worker environment, or in the ignored `.local/testnet-seller.env` for local development. Keep the key out of the web service.
- **Agent buyer:** open `/docs#agent-client` for quote-only, explicit-payment, and receipt commands. `/llms.txt` links to public discovery, and `/openapi.json` describes the HTTP contract.

Run `npm test` for the offline suite. The runner limits parallel integration files because each creates a schema in the same PostgreSQL cluster. After a production build, run `npx playwright install --with-deps chromium --only-shell` and `npm run test:browser` for the browser buyer journey. Set TASKROUTE_TEST_DATABASE_URL to a PostgreSQL connection for the database integration cases. CI runs these cases with an isolated PostgreSQL service. Set TASKROUTE_CHECK_LIVE_SUPPLIER=1 locally to check one unsigned supplier quote on Hedera testnet.

## Find x402 suppliers

Select Hedera testnet or mainnet, then search the supplier directory by capability or endpoint. The request form also accepts discovery tasks such as "Find x402 endpoints for LLM inference", with CSV available on request. Agent clients use GET /api/catalog with network and q. A domain such as `0xpay.fun` filters listed endpoint hosts and their subdomains. Search covers the named catalogs and operator sources.

Discovery combines Blocky402 and AMNT Bazaar by network, the Spread operator manifest on testnet, and read-only unsigned Rhizo challenge checks. Each result distinguishes advertised terms from a 402 challenge and reports incomplete or unavailable sources. The probes use fixed public examples. Buyer requests stay inside TaskRoute. Discovery neither signs nor settles payments, and an unsigned quote does not establish delivery. Paid execution uses only approved testnet routes. With DATABASE_URL configured, TaskRoute retains one independently refreshed catalog snapshot per network and reuses observations for up to a minute. Run npm run catalog:refresh for one full refresh, or add -- --watch to refresh both networks in a dedicated process every minute. The command does discovery only.

For task-based discovery, open the supplier search or send:

```sh
curl -sS "$TASKROUTE_URL/api/discovery" \
  -H 'Content-Type: application/json' \
  -d '{"query":"find an API for crypto market prices","network":"hedera:testnet","includeWeb":false}'
```

TaskRoute searches indexed offers on the selected network using the request and related capability terms. A named domain stays part of all indexed filters. The response keeps the catalog evidence and CSV apart from optional public web leads. GitHub can surface public repositories without an API key. With explicit opt-in and a configured daily allowance, Firecrawl can search the broader web and an OpenAI model can suggest additional terms. External providers receive only the public research query. A discovered link never enters checkout on its own. The worker uses its existing approved suppliers and rechecks their x402 terms before payment.

Keep provider keys on the server. Paid discovery defaults to disabled. Set `TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY` to a positive cap on Vercel only when ready to enable it. The shared PostgreSQL database enforces both the overall allowance and a smaller allowance per caller each UTC day. Paid discovery requires the Vercel-managed client IP header and `ORDER_ACCESS_SECRET`. PostgreSQL stores keyed caller identifiers, with IPv6 addresses grouped by network prefix. Set `TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY=0` for judging to keep discovery on free sources.

## Architecture

The Next.js app serves the buyer interface, quote API, checkout, and protected order results. PostgreSQL holds quotes, confirmed settlements, supplier attempts, results, and refunds. The browser and external buyer agent share the same checkout and order records. A separate Node.js seller worker reconciles interrupted checkouts against Hedera Mirror Node, claims confirmed orders, purchases the approved supplier input, and records the result. Native checkout records the submitted payment and waits for the testnet Mirror Node to confirm its reference, parties, amount, asset and order memo. A facilitator success alone cannot start fulfillment. If native submission is interrupted, resume with the original signed payment. The server keeps the transaction ID and allows one bounded replay of an unacknowledged submission while those same signed bytes are valid. A definitive pre-submission rejection frees the buyer to request a new quote. A payment whose details cannot be verified stays pending. A failed supplier payment can proceed to refund when Hedera confirms the original transfer failed for insufficient balance and neither party moved funds. Supplier payments with missing or ambiguous evidence stay in review.

The worker removes prompts and request hashes from unused expired Rhizo quotes. It removes never-prepared unpaid quotes after a day. Prepared checkouts and recorded payment evidence are kept for recovery. The quote API caps bodies at 16 KiB and can return 429 with Retry-After when quote capacity is full. Prepared MetaMask quotes retain them until their delivery deadline so a late-indexed, timely payment can still be fulfilled. Pending and paid orders retain the input for fulfillment and reconciliation.

### Hosted setup

GET /api/readiness reports the database, catalog, worker and testnet checkout status without exposing credentials or balances. `catalogFresh` tracks durable PostgreSQL snapshots. `catalogAvailability` includes recent live or in-memory observations. The worker reports its liveness separately from its latest successful queue operation. Checkout pauses when the worker, seller reserve, or payment facilitator is unavailable. Each order checks its exact reserve and supplier terms.

| Service | Runtime | Required configuration |
| --- | --- | --- |
| Vercel web app | Next.js on Node.js 22 | Set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, `ORDER_ACCESS_SECRET`, `TASKROUTE_ORIGIN`, and `TASKROUTE_PUBLIC_URL`. Set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` before building if the browser needs WalletConnect. |
| Fulfillment worker | Node.js 22, install with `npm ci --include=dev`, start with `npm run worker` | Set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, `HEDERA_NETWORK=hedera:testnet`, and `HEDERA_SELLER_PRIVATE_KEY`. Put the seller signer in the worker environment only. |
| Neon PostgreSQL | One shared database for checkout and fulfillment | The Vercel app uses the pooled TLS connection. Point the worker at the same database. Both connection roles need to be able to initialize the order schema. The worker uses PostgreSQL as its queue. |

The current testnet worker runs on the operator's Windows machine. That machine must stay awake and online while taking orders. For a continuously available deployment, run the same worker on an always-on host.

Check the Neon project's compute allowance and restore window before operating around the clock. Queue polling and heartbeats keep the database active even when nobody has placed an order. [Neon compute usage](https://neon.com/docs/introduction/plans)

Set `TASKROUTE_ORIGIN` and `TASKROUTE_PUBLIC_URL` to the same public HTTPS origin. The former sets the resource URL signed by x402 clients. Enable `TASKROUTE_ALLOW_INDEXING=true` on the public release when its canonical hostname is ready.

When Vercel connects directly to the shared database, the worker needs no public URL. If you run a separate HTTP checkout API, set `TASKROUTE_CHECKOUT_UPSTREAM` and `TASKROUTE_CHECKOUT_ALLOWED_HOST` on Vercel to its exact HTTPS origin and hostname. The checkout API uses the same public x402 origin and database, and leaves both relay settings unset. Keep the seller key in the worker process.

**Worker preflight.** Start the continuous worker with the same database and seller account as the web app. After a successful worker pass, the web app can issue an unpaid quote. Copy its quote ID from the quote API response and run on the worker host:

```sh
npm run worker -- --check "$QUOTE_ID"
```

This verifies that the worker can see that quote in PostgreSQL and that its private key matches the active seller account on Hedera testnet. The check never starts the worker loop, signs a payment, or sends funds. Checkout requires the same compatible worker instance to have a heartbeat from the last 60 seconds and recent queue progress. The current 70-second progress limit covers the longest bounded I/O phase of 47.5 seconds and up to 22 seconds to publish its checkpoint. A stalled worker can remain visible as live while checkout is paused. Rhizo also requires progress from a worker with the Rhizo capability. Read-only quote previews and recovery of existing payments remain available when the worker is unavailable. Deploy the web and worker together with protocol v6 for conditional market orders. Retire v5 workers before opening conditional checkout. Confirm that conditionalCheckoutAvailable.testnet is true and that the web, checkout and accepting worker SHAs match. Conditional checkout stays at preview when an old worker is still reporting in, a build SHA is missing, or the worker is running another build. On rollback, drain or reconcile any accepted conditional orders with a v6 worker first.

Render's continuous background worker requires a paid compute plan. A free web service can sleep after 15 minutes of inactivity, so use a continuously running worker during judging. [Render free-tier limits](https://render.com/docs/free)

For release preflight, record the public repository commit and open the branded `/api/readiness`. Compare `release.webSha`, `release.checkoutSha`, and every entry in `release.acceptingWorkerShas` to that commit. The `release.workerProtocols` array should contain only `release.requiredWorkerProtocol`, matching `release.checkoutWorkerProtocol`. A missing SHA or an empty array leaves deployment parity unverified. Vercel, Render and Railway provide commit identifiers on supported Git deployments. On other hosts, set `TASKROUTE_BUILD_SHA` in the build or release pipeline from the exact revision being shipped.

The `dependencies` object distinguishes PostgreSQL connectivity, durable catalog readability, worker queue progress, the minimum seller reserve and facilitator availability. A `not_checked` value means an earlier prerequisite stopped that check. The per-order quote rechecks its own reserve.

Before recording, confirm the branded readiness endpoint reports both `workerReady.testnet` and `checkoutAvailable.testnet` as true. Request a BTC/USD quote against that exact origin and confirm its unsigned x402 challenge. With `HEDERA_BUYER_ACCOUNT_ID` set to the test buyer's numeric account, this command checks the challenge without a private key or a payment.

```sh
npm run agent:buy -- --url https://taskroute402.0xpay.fun --max-hbar 0.05 --challenge "Get a current BTC/USD market snapshot"
```

Then use a signed-out browser profile to verify an authorized order through delivery. Export the buyer and supplier transfers from that same order with `--require-independent-order` and the private counterparty attestation.

### Reconcile additional MetaMask transfers

The wallet signs a preparation message and receives a hold lasting up to two minutes. For an interrupted payment, resume the original transaction in the same browser tab. If MetaMask returned no hash, use the original hash from its Activity view. The buyer must keep the original recovery secret private.

If the buyer loses the browser and recovery data, an operator can find recent credits in the seller's Hedera testnet account. Search a UTC window of at most 24 hours. If the response reports truncation, use a narrower window. The list includes candidate credits. Recovery checks the original prepared wallet, order commitment, indexed sender, recipient, amount and consensus time before assigning a payment. It requires no buyer secret or signing key.

```sh
node --import tsx scripts/evm-reconcile.ts --find-deposits "$FROM_UTC" "$TO_UTC"
node --import tsx scripts/evm-reconcile.ts --recover "$DEPOSIT_TX"
```

A verified timely deposit can queue the paid order. A late deposit goes to refund review. Legacy deposits without a wallet-bound preparation require manual review. Use only an existing deposit reference. Recovery itself never signs a transfer.

If the original wallet holder needs a private receipt after operator recovery, run `node --import tsx scripts/export-order-receipt.ts --evm-message "$ORDER_ID"` on the operator host. Give the buyer the exact message and have them sign it with the wallet used to prepare the order. Within five minutes, run `node --import tsx scripts/export-order-receipt.ts --evm-proof "$ORDER_ID" "$ISSUED_AT" "$SIGNATURE"`. The command checks the signature against the prepared wallet and the exact order, transaction, and app origin. Send the resulting receipt privately to the verified buyer. The public transaction search never returns receipt access tokens.

A verified additional deposit is stored once for operator review and reserves its principal plus a refund fee. It does not start another order. Run the following on the operator host with its database and testnet seller account configured:

```sh
node --import tsx scripts/evm-reconcile.ts --list
node --import tsx scripts/evm-reconcile.ts --confirm-refund "$DEPOSIT_TX" "$REFUND_TX"
```

Use the first command to find the outstanding transfer and verify its payer and amount in HashScan. The second command records an existing refund only after Mirror Node confirms the exact seller, recipient and amount, and releases its reservation. It does not create or send a refund. Obtain authorization for any separate refund transfer.

### Local Vouch pilot

Set TASKROUTE_VOUCH_FALLBACK=true on the local web service to compare eligible unsigned BTC/USD quotes from Oracle7 and Vouch. The lowest estimated cost within the supported terms is selected. Vouch uses Hedera test USDC. The order pins the selected supplier, an atomic token cap, and a buffered HBAR-equivalent budget calculated using the testnet network rate. Once a buyer accepts a quote, the worker rechecks the pinned route and sends at most one paid supplier request. It never switches suppliers after a payment attempt. Missing settlement stays in review. The ledger lists test USDC debits separately from HBAR and labels the buffered conversion as a budgeted equivalent.

Vouch may share an upstream source with Oracle7, so these are separate payment routes and do not establish independent market data. The testnet treasury must separately cover the HBAR reservation and the test USDC input. Vouch's timestamp is the supplier's aggregation time. It does not establish when individual markets observed their prices.

## Market brief

When Rhizo is enabled, request `Get a BTC/USD market brief` for one fixed Hedera testnet price. TaskRoute buys and validates the Oracle7 snapshot. It then sends only the checked pair, price and availability of an observation time to Rhizo for a short explanation. When the brief exceeds the buyer’s cap but the snapshot alone fits, TaskRoute offers a separate price check for the snapshot. Choosing it starts a new estimate and requires its own checkout approval. Each purchase has a separate cap and durable transaction reference. TaskRoute delivers after both payments are verified and both outputs are saved. If one attempt is uncertain, the worker keeps its original transaction reference and pauses further purchases.

## Rhizo chat pilot

Enable TASKROUTE_RHIZO_TESTNET=true on the web app and worker. Submit a task beginning with "Ask Rhizo:" and a non-sensitive prompt. The free quote uses a fixed public sample. The worker sends your actual prompt only after buyer settlement and rejects any response that fails result validation. This route pays the approved Rhizo recipient in test HBAR with an independent fee payer, using the same order receipts and refunds as other paid tasks. The web and worker must run the same checkout protocol version.

## Supplier reconciliation

The worker persists a supplier attempt before sending the request. It allows one paid attempt per approved supplier step. A verified supplier debit is recorded even if the result is unusable. Refund processing begins when the existing order rules establish that a refund can be issued. An absent Mirror Node record cannot establish a supplier payment failure.

The worker makes up to 12 background checks for an uncertain supplier purchase. Single-input orders wait at least one minute between checks. Market brief steps wait at least 30 seconds. When it exhausts those checks, the order remains in review and the attempt is flagged for an operator. Run npm run supplier:review to list pending supplier records, or add -- <order-id> to check and save confirmed evidence from Hedera. This command never signs or sends a transaction. Inspect the original transaction for account, asset and amount before deciding whether to reconcile. Never request a replacement payment or clear the saved reference to retry. Failed delivery can be refunded when the supplier debit is verified or the supported no-debit failure is confirmed. Legacy orders retain their original payment evidence.

The local paid smoke-test command requires an explicitly authorized limit through npm run testnet:pay -- --max-hbar <limit> and a pinned testnet seller. It checks that the x402 challenge matches the actual quote amount before signing.

### Review a definitively failed refund

Run `node --import tsx scripts/refund-review.ts inspect <order-id>` with the operator database and testnet seller account configured. Inspection reads the original transaction evidence. An exact indexed failure showing no principal movement can qualify for one operator-authorized replacement. The original transaction and charged fee stay in the ledger. The replacement shares the original refund fee cap. A missing, ambiguous or duplicate-only record keeps the original attempt on hold.

## Conditional BTC/USD verification

Try “Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition.” This is a one-time test, with strict above or below comparisons. The fixed buyer quote covers the maximum Oracle7 branch. After buyer settlement, TaskRoute checks a recent, timestamped Kraken BTC/USD trade. If the rule is false, the worker delivers without buying a supplier input. If the rule is true, it saves that decision and attempts at most one Oracle7 purchase. Readings on opposite sides of the threshold produce a delivered Hold for review result. An unavailable required input follows the order's refund policy after any uncertain payment is reconciled. Oracle7 retrieval time and market observation time are reported separately.

The receipt and ledger distinguish confirmed supplier spend, unused budget, seller-paid fees and contribution before operating costs. A skipped order can earn a testnet receipt but provides no evidence of a paid supplier input. The order exporter keeps buyer classification and on-chain evidence separate.

The buyer CLI checks both the quote and delivery against the threshold in the original request. Its private payment and receipt files keep that threshold for recovery. For an earlier or browser-exported conditional receipt with no saved threshold, add `--expected-condition` with the original task text to the read-only `--receipt` command.

## Economics and evidence

Each offer includes the live supplier price, configured operating cost, recent refund losses per completed order, and the greater of a 20% contribution on successful delivery costs or a 0.005 test HBAR floor. The loss allowance uses at most 30 finalized orders from the last 30 days. It divides observed supplier and fee losses from refunds across successful deliveries. Until there is a delivered order, the quote reserves the observed losses against the next delivery. The amount is fixed once quoted. The quote separates the supplier estimate, configured operating cost, expected refund losses and expected contribution. These are testnet estimates. The worker rechecks supplier terms before it buys. The order ledger recognizes a testnet receipt after delivery. It also records confirmed supplier costs and refunds. An observed supplier debit still counts as a cost when no usable result was delivered.

Before quoting and again before checkout, the app checks the seller's Hedera testnet HBAR balance. It allocates enough for the supplier, the buyer's principal and a possible refund fee. The checkout reservation is serialized per seller to prevent concurrent orders from claiming the same balance. A successful order must retain at least 0.005 HBAR after supplier cost and the configured seller job cost. Set TASKROUTE_JOB_COST_TINYBARS on the checkout host from measured costs. Include variable inference and compute, and allocate recurring infrastructure and support costs across expected completed orders. Preserve real-currency bills and the conversion used to estimate the test-HBAR equivalent. Set zero only if measured costs support it. Readiness reports whether a value is configured. An unset cost is excluded from the quote estimate and is shown as unconfigured. The quote stores the configured operating cost and refund allowance. Checkout uses the higher of the stored operating cost and the current estimate. If that would cut into the quote’s refund-loss allowance or minimum contribution, it stops before payment. The optional Vouch route also checks uncommitted test USDC before selection, then checks capacity again under the checkout lock. The approved successful payment routes have separate network fee payers. The refund fee cap is 0.05 HBAR per order and is kept as reserve, so a lightly funded seller may decline even when the markup is positive.

### Export the demo-period ledger

Run the operator export with database access and the seller account configured. The command only reads PostgreSQL and the public testnet Mirror Node. Select the full event window in UTC, with an inclusive start and an exclusive end. The historical window below is an example.

```sh
mkdir -p .local
npm run --silent demo:ledger -- --from 2026-12-04T15:00:00Z --to 2026-12-04T18:00:00Z > .local/demo-ledger.json
```

The export includes HashScan links, principal transfers, network fees split by payer, and unresolved references. Cash movements use consensus time. Earned testnet receipts use the recorded delivery time. A window can contain a cash receipt and the delivery can fall in a later window. The net transfer movement excludes operating costs and is not a profit figure. A legacy order with no recorded delivery timestamp is shown for reconciliation and does not contribute to recognized receipts. The report covers recorded TaskRoute order transactions for this seller. Treasury funding and direct supplier probes outside those orders are outside its scope. Separately recorded MetaMask deposits and their verified refunds are shown independently of earned receipts. Unmatched deposits remain refund liabilities until reconciled.

For each reconciled delivered or refunded HBAR order, the export reports earned receipts, supplier debits, seller-paid network fees and contribution before operating expenses. A refunded order can show a loss even when all buyer principal was returned. Open orders, orders with incomplete transfer evidence, and mixed-asset orders stay out of the contribution total. Use the full order window to include payments made before delivery. The report keeps operating expenses and testnet cash movements separate.

- Use `--counterparties` with a private JSON array of records containing `orderId`, `classification` (`builder-controlled` or `independent-attested`), and an `evidence` note. Unlabeled orders remain unclassified. Attestation text stays out of the export. Testnet receipts are never real revenue.
- Add `--builder-accounts` with a private JSON array of numeric Hedera IDs. Matching buyers are classified as builder-controlled even if an attestation labels them independent. The seller's own account is always treated as builder-controlled.
- Add `--require-independent` to require one independently attested delivery with both payments reconciled in the selected window. Use `--require-independent-order <order-id>` to export and require the buyer's exact qualifying order. Use `--order <order-id>` to inspect one order without requiring that it qualify.
- Use `--estimates` with a private JSON array of records containing `category` (`inference`, `hosting`, or `support`), `microUsd` as an integer string, and a `basis` note. One USD equals one million micro-USD. Missing estimates appear as null and stay separate from observed test HBAR amounts.
