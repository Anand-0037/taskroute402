# TaskRoute 402

TaskRoute lets people and agents request a USD crypto market snapshot, approve a fixed price on Hedera testnet, and receive the result after the seller agent buys the upstream snapshot. The current release uses Oracle7 for HBAR, BTC, ETH, SOL, and USDC.

## Run locally

Use Node.js 22 (see `.nvmrc`) in Linux or WSL. Install with `npm ci` and copy `.env.example` to `.env.local`. Run `npm run db` unless you already have PostgreSQL configured. Run `npm run dev` for the web app.

- **Web service:** set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, and `ORDER_ACCESS_SECRET` (at least 32 characters). Set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` for WalletConnect. Native x402 agents and the MetaMask browser path can use the API independently of WalletConnect.
- **Fulfillment worker:** run `npm run worker` in a separate process with the same database and seller account. Set the seller's testnet private key in the worker environment, or in the ignored `.local/testnet-seller.env` for local development. Keep the key out of the web service.
- **Agent buyer:** open `/docs#agent-client` for quote-only, explicit-payment, and receipt commands. `/llms.txt` links to public discovery, and `/openapi.json` describes the HTTP contract.

## Free lookup

Select Hedera testnet or mainnet to download the Blocky402 catalog CSV for that network or look up the current network exchange rate. Catalog entries reflect listed terms. Payments and fulfillment use Hedera testnet.

## Architecture

The Next.js app serves the buyer interface, quote API, checkout, and protected order results. PostgreSQL holds quotes, confirmed settlements, supplier attempts, results, and refunds. The browser and external buyer agent share the same checkout and order records. A separate Node.js seller worker reconciles interrupted checkouts against Hedera Mirror Node, claims confirmed orders, purchases the approved supplier input, and records the result. A payment whose amount or parties cannot be verified stays pending. A failed supplier payment can proceed to refund when Hedera confirms the original transfer failed for insufficient balance and neither party moved funds. Supplier payments with missing or ambiguous evidence stay in review.

### Hosted setup

| Service | Runtime | Required configuration |
| --- | --- | --- |
| Vercel web app | Next.js on Node.js 22 | Set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, `ORDER_ACCESS_SECRET`, `TASKROUTE_ORIGIN`, and `TASKROUTE_PUBLIC_URL`. Set `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` before building if the browser needs WalletConnect. |
| Render background worker | Node.js 22, build with `npm ci --include=dev`, start with `npm run worker` | Set `DATABASE_URL`, `HEDERA_SELLER_ACCOUNT_ID`, `HEDERA_NETWORK=hedera:testnet`, and `HEDERA_SELLER_PRIVATE_KEY`. Put the seller signer in the worker environment only. |
| Durable PostgreSQL | One database for both processes | Use connection URLs reachable from the respective hosts, with the database provider's TLS settings. Both connection roles need to be able to initialize the order schema. The worker uses PostgreSQL as its queue. |

Set `TASKROUTE_ORIGIN` and `TASKROUTE_PUBLIC_URL` to the same public HTTPS origin. The former sets the resource URL signed by x402 clients. Enable `TASKROUTE_ALLOW_INDEXING=true` on the public release when its canonical hostname is ready.

**Worker preflight.** Request an unpaid quote on the intended web deployment and copy its quote ID from the quote API response. On the worker host, run:

```sh
npm run worker -- --check "$QUOTE_ID"
```

This verifies that the worker can see that quote in PostgreSQL and that its private key matches the active seller account on Hedera testnet. The check never starts the worker loop, signs a payment, or sends funds. Start the worker normally after the check passes.

Render's continuous background worker requires a paid compute plan. A free web service can sleep after 15 minutes of inactivity, so use a continuously running worker during judging. [Render free-tier limits](https://render.com/docs/free)

Before recording, use a signed-out browser to open the public app and docs. Request a quote and check that the unsigned x402 challenge names the public HTTPS origin. Then verify an authorized purchase through delivery and reconcile its buyer and supplier transfers in the demo ledger.

## Economics and evidence

The quote adds **0.01 HBAR** to the live supplier price. The worker rechecks supplier terms before it buys. The order ledger recognizes a testnet receipt after delivery. It also records confirmed supplier costs and refunds. An observed supplier debit still counts as a cost when no usable result was delivered.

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
- Use `--estimates` with a private JSON array of records containing `category` (`inference`, `hosting`, or `support`), `microUsd` as an integer string, and a `basis` note. One USD equals one million micro-USD. Missing estimates appear as null and stay separate from observed test HBAR amounts.
