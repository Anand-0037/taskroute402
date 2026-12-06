# TaskRoute 402 — Operations runbook

Deployment, worker, reconciliation and ledger procedures. For the project overview, see the [README](../README.md).

TaskRoute is a subcontracting agent for people and independent agents. A buyer describes the work in their own words. TaskRoute matches each step to an approved supplier contract, checks live prices, and quotes one fixed price when it can fulfill the whole request on Hedera testnet. Its own account purchases the inputs, and the buyer receives the results with payment evidence. Free directory and Hedera network-rate lookups can accompany a paid result.

## Try without a wallet

1. Open the [conditional purchase walkthrough](https://taskroute402.0xpay.fun/capabilities/conditional-market-verification) to see how a buyer’s BTC/USD rule can trigger or skip a second purchase.
2. Try an [unsigned market snapshot](https://taskroute402.0xpay.fun/?capability=market-snapshot&pair=BTC-USD#request). Leave the order limit blank. If a supplier has no live quote, use the walkthrough to inspect the two possible decisions.
3. Agents can run the copyable request in the [API quickstart](https://taskroute402.0xpay.fun/docs#quickstart).

[GitHub Actions](https://github.com/Anand-0037/taskroute402/actions) shows the checks for each published commit. Browser regressions simulate wallets and supplier states. [Live readiness](https://taskroute402.0xpay.fun/api/readiness) reports the deployed checkout separately. Paid checkout uses Hedera testnet, and conditional checkout depends on a compatible worker and live supplier availability.

```text
Browser or buyer agent → fixed quote → Hedera settlement
                                         ↓
                         PostgreSQL → seller worker → approved suppliers
                                         ↓
                              Result or refund → HashScan-linked ledger
```

## Demo and testnet evidence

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

TaskRoute searches indexed offers on the selected network using the request and related capability terms. A named domain stays part of all indexed filters. The response keeps the catalog evidence and CSV apart from optional public web leads. GitHub can surface public repositories without an API key. With explicit opt-in and a configured daily allowance, Firecrawl can search the broader web and an OpenAI model can suggest additional terms. The Supplier Search form offers these as separate choices. The API accepts `useAI: true` for interpretation and `includeWeb: true` for leads. If an older client omits `useAI`, `includeWeb` also permits interpretation. If the model is unavailable, the result is labeled and uses catalog terms. External providers receive only the public research query. A discovered link never enters checkout on its own. The worker uses its existing approved suppliers and rechecks their x402 terms before payment.

Keep provider keys on the server. Paid discovery defaults to disabled. Set `TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY` to a positive cap on Vercel only when ready to enable it. The shared PostgreSQL database enforces both the overall allowance and a smaller allowance per caller each UTC day. Paid discovery requires the Vercel-managed client IP header and `ORDER_ACCESS_SECRET`. PostgreSQL stores keyed caller identifiers, with IPv6 addresses grouped by network prefix. Set `TASKROUTE_DISCOVERY_EXTERNAL_PER_DAY=0` for judging to keep discovery on free sources.

## Assisted task planning

Use **Plan an unfamiliar request** in the request form, or call POST /api/plan with task, network and optional allowExternal. Recognized work produces a plan without inference. For unfamiliar public or non-sensitive requests, explicit consent allows one provider call and an optional fallback on a temporary provider failure. Review the proposed objective, any conditional purchase and the exact task to send to POST /api/quote. The quote and worker retain their existing supplier, budget, deadline and payment checks.

Set TASKROUTE_PLANNER_PROVIDER to groq or gemini, set its server-only key from .env.example, and explicitly set TASKROUTE_PLANNER_DAILY_NANO_USD. The cap is shared across requests for the UTC day. For example, 10000000 is USD 0.01. The optional TASKROUTE_PLANNER_FALLBACK selects the other configured provider. Inference stays off without a positive budget and PostgreSQL. Each attempt holds a maximum-cost allowance until token usage is recorded. When usage is unknown, the allowance remains reserved for the day. The demo ledger reports model usage and unmetered allowances separately from Hedera transfers and excludes prompt text.

Run npm run planner:benchmark for the offline rules baseline. With approved inference spend and a dedicated local database, run npm run planner:benchmark -- --live --provider groq and repeat with gemini. Both use the same cases and budget guard. Results are comparable only when neither run is cut short by provider availability or its daily cap.

## Check a video brief

A short product video request in the browser reports that video delivery is unavailable. Agent clients can explicitly request a supplier research preview by sending the task to `POST /api/quote` with `"checkVideoSupplier": true`. TaskRoute checks x402video with a fixed public sample for a five-second vertical MP4. If the unsigned challenge passes validation, the response shows the observed Base mainnet USDC supplier price. The supplier receives only the sample, and the response contains no TaskRoute checkout.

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

This verifies that the worker can see that quote in PostgreSQL and that its private key matches the active seller account on Hedera testnet. The check never starts the worker loop, signs a payment, or sends funds. Checkout requires the same compatible worker instance to have a heartbeat from the last 60 seconds and recent queue progress. The current 70-second progress limit covers the longest bounded I/O phase of 47.5 seconds and up to 22 seconds to publish its checkpoint. A stalled worker can remain visible as live while checkout is paused. Rhizo also requires progress from a worker with the Rhizo capability. Read-only quote previews and recovery of existing payments remain available when the worker is unavailable. Deploy the web and worker together with the same worker protocol version. Retire workers on older protocols before opening conditional or combined checkout. Confirm that conditionalCheckoutAvailable.testnet is true and that the web, checkout and accepting worker SHAs match. Conditional checkout stays at preview when an old worker is still reporting in, a build SHA is missing, or the worker is running another build. Before rolling back to an older web and worker release, pause new checkout, let open quotes expire, and drain or reconcile accepted conditional and combined orders with the matching worker.

Render's continuous background worker requires a paid compute plan. A free web service can sleep after 15 minutes of inactivity, so use a continuously running worker during judging. [Render free-tier limits](https://render.com/docs/free)

For release preflight, record the public repository commit and open the branded `/api/readiness`. Compare `release.webSha`, `release.checkoutSha`, and every entry in `release.acceptingWorkerShas` to that commit. The `release.workerProtocols` array should contain only `release.requiredWorkerProtocol`, matching `release.checkoutWorkerProtocol`. A missing SHA or an empty array leaves deployment parity unverified. Vercel, Render and Railway provide commit identifiers on supported Git deployments. On other hosts, set `TASKROUTE_BUILD_SHA` in the build or release pipeline from the exact revision being shipped.

Run the public release check before opening an order. It checks the exact web, checkout and accepting worker build, plus the capability and a budgetless price preview. It opens no order and uses no wallet.

```sh
npm run release:check -- --url https://taskroute402.0xpay.fun --flow scoutbook-composition --commit "$RELEASE_SHA"
```

Use `--flow snapshot` to check the BTC/USD path independently. The command exits with a failure when the release cannot be verified. For split hosting, the public web app holds new quote checkout and payment preparation until all release identities match. The checkout origin still handles recovery for existing signed payments and MetaMask transfers.

The `dependencies` object distinguishes PostgreSQL connectivity, durable catalog readability, worker queue progress, the minimum seller reserve and facilitator availability. A `not_checked` value means an earlier prerequisite stopped that check. The per-order quote rechecks its own reserve.

Before recording, confirm the branded readiness endpoint reports both `workerReady.testnet` and `checkoutAvailable.testnet` as true. Request a BTC/USD quote against that exact origin and confirm its unsigned x402 challenge. Set `HEDERA_BUYER_ACCOUNT_ID` to the test buyer's numeric account and `BUYER_CAP_HBAR` to their limit after reviewing the current estimate. This command checks the challenge without a private key or a payment.

```sh
npm run agent:buy -- --url https://taskroute402.0xpay.fun --max-hbar "$BUYER_CAP_HBAR" --challenge "Get a current BTC/USD market snapshot"
```

Then use a signed-out browser profile to verify an authorized order through delivery. Export the buyer and supplier transfers from that same order with `--require-independent-order` and the private counterparty attestation.

### Pause and drain checkout

On the checkout host, set `DATABASE_URL` and `HEDERA_SELLER_ACCOUNT_ID` for the active Testnet seller. Keep the worker running so it can deliver or reconcile accepted orders.

```sh
npm run checkout:control -- status
npm run checkout:control -- pause
npm run checkout:control -- status
```

The pause is shared by instances using that seller and database. It holds new payable quotes, payment challenges, and reservations. Budgetless price previews, original payment recovery, receipts, fulfillment, and refunds stay available. An authorization already reserved when the pause commits can finish. Check outstanding quotes, prepared payments, orders in progress, and unresolved reviews before moving traffic or stopping the compatible checkout host. A public status display may take a refresh cycle to reflect the change.

While intake is paused, run `npm run release:check -- --url https://taskroute402.0xpay.fun --commit <full-release-sha> --flow snapshot --phase paused`. This checks matching web and worker releases, the paused checkout, and a budgetless supplier preview without signing or spending. After the matching web, checkout, and worker builds are serving and the paused check passes, run `npm run checkout:control -- resume` and repeat the public release check with `--phase active`. When reverting to a build that predates this setting, keep its intake closed at the routing layer until outstanding work has been drained.

### Reconcile additional MetaMask transfers

The wallet signs a preparation message and receives a hold lasting up to two minutes. For an interrupted payment, resume the original transaction in the same browser tab. If MetaMask returned no hash, use the original hash from its Activity view. The buyer must keep the original recovery secret private.

If the buyer loses the browser and recovery data, an operator can find recent credits in the seller's Hedera testnet account. Search a UTC window of at most 24 hours. If the response reports truncation, use a narrower window. The list includes candidate credits. Recovery checks the original prepared wallet, order commitment, indexed sender, recipient, amount and consensus time before assigning a payment. It requires no buyer secret or signing key.

```sh
node --import tsx scripts/evm-reconcile.ts --find-deposits "$FROM_UTC" "$TO_UTC"
node --import tsx scripts/evm-reconcile.ts --recover "$DEPOSIT_TX"
```

A verified timely deposit can queue the paid order. A late deposit goes to refund review. Legacy deposits without a wallet-bound preparation require manual review. Use only an existing deposit reference. Recovery itself never signs a transfer.

If the original wallet holder needs a private receipt after operator recovery, run `node --import tsx scripts/export-order-receipt.ts --evm-message "$ORDER_ID"` on the operator host. Use the same HTTPS origin and ORDER_ACCESS_SECRET as the active checkout. Give the buyer the exact message and have them sign it with the wallet used to prepare the order. Within five minutes, run `node --import tsx scripts/export-order-receipt.ts --evm-proof "$ORDER_ID" "$ISSUED_AT" "$SIGNATURE"`. The command checks the signature against the prepared wallet and the exact order, transaction, and app origin. Send the resulting receipt privately to the verified buyer. The public transaction search never returns receipt access tokens.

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

## Combined paid work on Hedera testnet

Describe both outputs in your own words, such as “Write a short welcome note and find open crypto contests and bounties.” TaskRoute matches the two results independently. You can ask for the shortlist before or after a text task or a market snapshot. A combined quote requires eligible live terms for both steps. If any step cannot be fulfilled, the request can show supplier listings for that step without opening checkout.

You can also request a dependent output such as “Write a short welcome note, then translate it into Spanish.” The server matches each step to an approved adapter and sets one buyer price plus a separate supplier cap per step. After buyer settlement, the worker verifies each purchase and releases both outputs in one private receipt. The public ledger records the payment evidence without publishing the input.

Try “Find open crypto contests and bounties, then summarize the shortlist in two sentences.” The Scoutbook step produces publisher links and reported deadlines. After that debit is verified, TaskRoute sends up to three public titles and dates to Rhizo. The private receipt includes both results and separate transaction links. This order needs both `TASKROUTE_SCOUTBOOK_TESTNET=true` and `TASKROUTE_RHIZO_TESTNET=true` and the matching worker release (protocol 13). Do not enable the extra Scoutbook checkout until testnet delivery is verified.

Combined checkout requires a compatible worker at the exact web release. Enable TASKROUTE_RHIZO_TESTNET=true when a step buys Rhizo text work. Enable TASKROUTE_SCOUTBOOK_TESTNET=true when a step buys Scoutbook data. Check composedCheckoutAvailable.testnet for ordinary combined orders and the applicable Scoutbook availability before attempting checkout. If a step cannot be priced or the combined request exceeds the buyer cap, the quote includes no payment action. Translation or summarization can use the verified first text result. TaskRoute keeps the first output intact and stops before the second purchase if the complete handoff exceeds the supplier's prompt limit. Use a mixed order for one paid deliverable with up to three independent fee or catalog lookups, for example “Show the Hedera network fee conversion, then write a short welcome note.” Check mixedCheckoutAvailable.testnet before attempting checkout. To combine a Scoutbook shortlist with a fee lookup, try “Find open crypto contests and bounties, and show the Hedera network fee conversion.” For a Scoutbook mixed order check mixedComposition.scoutbookAvailability in the capabilities response. The worker runs the lookups after buyer settlement and before any supplier purchase. If a required lookup fails, TaskRoute stops before supplier spend and sends the order to refund review. The private receipt contains both the paid output and the lookup results. Catalog attachments support up to 200 offers and disclose partial source coverage.

## Short text work on Hedera testnet

Enable TASKROUTE_RHIZO_TESTNET=true on the web app and worker. Ask for a short explanation, draft, translation, or summary in the same request form or quote API. For example, enter "Explain how a Merkle tree works in simple terms." Explanations use the supplier's model without web research. The explicit "Ask Rhizo:" form remains available for other short, non-sensitive text prompts. The free quote uses a fixed public sample. The worker sends your actual prompt only after buyer settlement and rejects any response that fails result validation. This route pays the approved Rhizo recipient in test HBAR with an independent fee payer, using the same order receipts and refunds as other paid tasks. The web and worker must run the same checkout protocol version.

## Crypto contests and bounties

Ask TaskRoute to find open crypto contests and bounties. It reads Scoutbook's shared feed without sending the buyer's brief, then returns up to five unique listings with upcoming supplier-reported deadlines and publisher links. The provider can return partial coverage. Check each source for eligibility and precise closing time. [Scoutbook feed contract](https://github.com/safwaankira/scoutbook/blob/main/src/app.ts#L131-L135)

The quote uses Scoutbook's native Hedera testnet offer and limits the purchase to that order's approved cost. Checkout is in preview by default. After verifying delivery on testnet, opt in on the checkout web service with `TASKROUTE_SCOUTBOOK_TESTNET=true` and use a web and worker deployment from the same build (protocol 13, matching the application's exact version).

```sh
npm run agent:buy -- --url http://127.0.0.1:3000 "Find open crypto contests and bounties"
npm run agent:buy -- --url http://127.0.0.1:3000 "Make a short product video with captions"
```

The read-only CLI can check an outcome without naming a capability or providing a budget. If TaskRoute cannot quote the work, the client returns any same-network supplier shortlist included in the quote response.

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

### Publish a public copy on Hedera

The `/ledger` page displays confirmed testnet commitments when a topic is configured. Configure `HEDERA_HCS_TOPIC_ID` on the web and operator hosts after creating the topic. Keep the seller key on the operator host. The topic uses the seller submit key and has no admin key. This audit path runs separately from checkout and fulfillment.

Prepare a topic transaction and inspect its plan with `npm run hcs:create -- --max-fee-tinybars N`. Replace `N` with the approved network-fee ceiling. On the operator host, add `--execute` only after approving this transaction. `npm run hcs:create -- --status` reads the recorded creation status. If submission is interrupted, use the original command and its recorded transaction for reconciliation.

After generating the reconciled report below, run:

```sh
npm run hcs:publish -- --report .local/demo-ledger.json --output .local/public-ledger.json
npm run hcs:verify -- --file .local/public-ledger.json
```

Publication defaults to a dry run. The verifier checks the file against an existing Mirror Node commitment, so a new export can match only after publication is confirmed. An authorized publication uses the same report and adds `--execute --max-fee-tinybars N --max-total-fee-tinybars TOTAL` on the operator host. `TOTAL` must cover every planned message at its fee ceiling. An interrupted publication retains its original transaction IDs. HCS fees are separate platform expenses.

Use the browser at `/ledger` or the read-only verifier to check the exact downloaded bytes. A matching hash proves integrity of the published copy. Review its HashScan transaction links for the underlying evidence. Buyer independence is operator-attested, and all reported amounts are testnet activity.

### Export the demo-period ledger

Run the operator export with database access and the seller account configured. The command only reads PostgreSQL and the public testnet Mirror Node. Select the full event window in UTC, with an inclusive start and an exclusive end. The historical window below is an example.

```sh
mkdir -p .local
npm run --silent demo:ledger -- --from 2026-12-04T15:00:00Z --to 2026-12-04T18:00:00Z > .local/demo-ledger.json
```

The export includes HashScan links, principal transfers, network fees split by payer, and unresolved references. Cash movements use consensus time. Earned testnet receipts use the recorded delivery time. A window can contain a cash receipt and the delivery can fall in a later window. The net transfer movement excludes operating costs and is not a profit figure. A legacy order with no recorded delivery timestamp is shown for reconciliation and does not contribute to recognized receipts. The report covers recorded TaskRoute order transactions for this seller. Treasury funding and direct supplier probes outside those orders are outside its scope. Separately recorded MetaMask deposits and their verified refunds are shown independently of earned receipts. Unmatched deposits remain refund liabilities until reconciled.

For each reconciled delivered or refunded HBAR order, the export reports earned receipts, supplier debits, seller-paid network fees and contribution before operating expenses. A refunded order can show a loss even when all buyer principal was returned. Open orders and orders with incomplete evidence stay out of the contribution total. A reconciled Vouch order shows net test HBAR movement and confirmed test USDC supplier spend in their original units. Its HBAR quote conversion is a budget estimate. The export leaves combined contribution unset and reports mixed-asset cash flows separately. HCS publication currently accepts HBAR-only periods. Use the full order window to include payments made before delivery. The report keeps operating expenses and testnet cash movements separate.

- Use `--counterparties` with a private JSON array of records containing `orderId`, `classification` (`builder-controlled` or `independent-attested`), and an `evidence` note. Unlabeled orders remain unclassified. Attestation text stays out of the export. Testnet receipts are never real revenue.
- Add `--builder-accounts` with a private JSON array of numeric Hedera IDs. Matching buyers are classified as builder-controlled even if an attestation labels them independent. The seller's own account is always treated as builder-controlled.
- Add `--require-independent` to require one independently attested delivery with a saved result and both payments reconciled in the selected window. Use `--require-independent-order <order-id>` to export and require the buyer's exact qualifying order. Use `--order <order-id>` to inspect one order without requiring that it qualify.
- Use `--estimates` with a private JSON array of records containing `category` (`inference`, `hosting`, or `support`), `microUsd` as an integer string, and a `basis` note. One USD equals one million micro-USD. Missing estimates appear as null and stay separate from observed test HBAR amounts.
