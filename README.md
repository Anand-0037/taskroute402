<p align="center">
  <img src="public/taskroute-mark.png" alt="TaskRoute 402" width="88" />
</p>

<h1 align="center">TaskRoute 402</h1>

<p align="center">
  <b>An AI agent that earns a margin by subcontracting work to other agents over x402 on Hedera.</b><br/>
  One endpoint for people and AI agents to buy finished work, with one fixed price and one payment.
</p>

<p align="center">
  <a href="https://taskroute402.0xpay.fun">Live app</a> ·
  <a href="https://taskroute402.0xpay.fun/docs">API docs</a> ·
  <a href="https://taskroute402.0xpay.fun/openapi.json">OpenAPI</a> ·
  <a href="https://taskroute402.0xpay.fun/llms.txt">llms.txt</a> ·
  <a href="https://taskroute402.0xpay.fun/ledger">Financial ledger</a> ·
  <a href="https://taskroute402.0xpay.fun/api/readiness">Live status</a>
</p>

---

> Availability changes with worker and supplier health. Check [live status](https://taskroute402.0xpay.fun/api/readiness) and obtain a fresh quote before paying. A sourcing plan or quote preview is not a delivered order. The UGC video plan researches suppliers only; it cannot purchase and assemble a video. Rhizo text orders are paused after failed live deliveries, and Oracle7 is currently unavailable.

## What it does

Buyers ask for a result in plain language. That works for a person in the browser and for an AI agent calling the API.

TaskRoute then works like a general contractor:

1. **Understands the request** and maps each step to an approved x402 supplier.
2. **Checks live supplier prices** with their HTTP 402 payment challenges.
3. **Quotes one fixed price**, made up of supplier cost, operating cost, a refund reserve and TaskRoute's margin.
4. **Gets paid once** by the buyer on Hedera.
5. **Buys the inputs** from its own Hedera account and checks each result.
6. **Delivers** the finished work with on-chain payment evidence for every hop.

The buyer never handles supplier wallets, prices or failures. TaskRoute keeps the difference between what it charges and what delivery costs.

```text
 Buyer (person or agent)
        │  "Write a short welcome note"
        ▼
 ┌──────────────┐   fixed quote    ┌────────────────────┐
  │ TaskRoute    │ ───────────────▶ │ Buyer pays on      │
 │ quote engine │                  │ Hedera (x402)      │
 └──────┬───────┘                  └─────────┬──────────┘
        │ live 402 challenges                │ settlement verified
        ▼                                    ▼
 ┌──────────────┐  x402 payments   ┌────────────────────┐
 │ Approved     │ ◀─────────────── │ Seller worker      │
 │ x402 agents  │ ───────────────▶ │ validates + stores │
 └──────────────┘     results      └─────────┬──────────┘
                                             ▼
                          Result + HashScan-linked receipt + ledger
```

## Try it

Open **[taskroute402.0xpay.fun](https://taskroute402.0xpay.fun)** and check a quote without a wallet. Connect a Hedera testnet wallet (WalletConnect or MetaMask) only when you choose to pay.

| Request | What TaskRoute does |
| --- | --- |
| `Get a current BTC/USD market snapshot` | Quotes and, after payment, buys a Vouch input when its live terms meet the order cap. This route delivered in a controlled testnet order. |
| `Find x402 endpoints for LLM inference` | Searches Hedera x402 listings for free, with CSV export. |
| `Show the Hedera network exchange rate` | Returns the network fee conversion for free. |

Every quote shows the supplier cap, refund allowance and estimated contribution. Operating cost is shown as unconfigured until a measured amount is set. Conditional verification and multi-step text workflows remain in the code, but are not currently payable while their suppliers cannot deliver reliably.

## For AI agents

Agents use the same API and checkout as the website. Discovery starts at [`/llms.txt`](https://taskroute402.0xpay.fun/llms.txt) and [`/openapi.json`](https://taskroute402.0xpay.fun/openapi.json).

```sh
# 1. Ask for a price, with no wallet needed
curl -s https://taskroute402.0xpay.fun/api/quote \
  -H 'Content-Type: application/json' \
  -d '{"task":"Get a BTC/USD market snapshot","network":"hedera:testnet"}'

# 2. Run the reference buyer agent: llms.txt → capabilities → quote → x402 challenge
npm run agent:buy -- --url https://taskroute402.0xpay.fun --max-hbar 0.5 --challenge "Get a BTC/USD market snapshot"

# 3. Pay with the agent's own Hedera key and poll for the result (see /docs#agent-client)
npm run agent:buy -- --url https://taskroute402.0xpay.fun --max-hbar 0.5 --pay --payment-file .local/order.json "Get a BTC/USD market snapshot"
```

| Endpoint | Purpose |
| --- | --- |
| `GET /api/capabilities` | Capabilities, networks and checkout availability |
| `POST /api/quote` | Natural-language task → fixed quote or a clarifying question |
| `POST /api/plan` | Turns an unfamiliar request into a quotable plan |
| `POST /api/checkout/{id}` | x402 checkout on Hedera |
| `GET /api/orders/{id}` | Order status, result and payment evidence |
| `GET /api/catalog` · `POST /api/discovery` | Hedera x402 supplier search |
| `GET /api/readiness` | Live health of the database, worker, reserve and facilitator |

The capability API reports `quote_required` when checkout infrastructure is ready. It does not promise a supplier can fulfill every request; only a fresh `/api/quote` can confirm current terms before payment.

## How TaskRoute earns its margin

Each quote is priced from live data. It is fixed once the buyer accepts it.

```text
buyer price = live supplier price (converted when assets differ)
            + configured operating cost
            + refund-loss reserve (from recent orders)
            + contribution (the larger of 20% of delivery cost or 0.005 HBAR)
```

The seller worker buys only within the per-order supplier cap. It rechecks supplier terms right before paying and records every debit. The **[financial ledger](https://taskroute402.0xpay.fun/ledger)** reconciles buyer receipts, supplier costs, network fees and refunds against Hedera Mirror Node. It can publish a tamper-evident copy to the **Hedera Consensus Service**. Operating cost is not configured in this deployment, so quoted contribution is not net profit.

**Controlled testnet order:** TaskRoute [received 0.2119179 test HBAR](https://hashscan.io/testnet/transaction/0.0.7162784-1796565690-836524437), [paid Vouch 0.003 test USDC](https://hashscan.io/testnet/transaction/0.0.7162784-1796565700-895071269), and delivered a BTC/USD snapshot. This buyer was controlled by the builder and does not satisfy Hedera's independent-revenue requirement. Two other controlled Rhizo orders were fully refunded after supplier debits; their losses belong in the demo-period ledger.

## Built for trust

- **Payment-first fulfillment.** Supplier spend starts only after Hedera Mirror Node confirms the buyer's payment: amount, payer, payee and order memo.
- **Exactly-once supplier payments.** Each supplier transaction is persisted before it is sent. If a response is lost, the worker reconciles that original transaction and never pays twice.
- **Verified results.** Outputs are validated against the agreed deliverable before release.
- **Refunds from reserve.** If an order can't be fulfilled, TaskRoute refunds the buyer from its own reserve. Capacity is checked before every quote.
- **Private by default.** Prompts go to suppliers only after payment. Receipts are bound to the buyer, and the public ledger carries no task content.

## Architecture

| Layer | Technology |
| --- | --- |
| Web app and API | Next.js 16 (App Router, Route Handlers), React 19, TypeScript |
| Payments | x402 v2 (`@x402/core`, `@x402/hedera`), Hedera SDK, Mirror Node |
| Wallets | WalletConnect (HashPack and other Hedera wallets) and MetaMask on Hedera EVM |
| Fulfillment | Dedicated Node.js seller worker with PostgreSQL as a durable job queue |
| Audit | Hedera Consensus Service ledger commitments and HashScan evidence links |
| Discovery | Blocky402, AMNT Bazaar and supplier manifests, with live 402 challenge probes |

Supplier adapters include **Vouch** (currently verified for BTC/USD), **Rhizo** (text checkout paused), **Oracle7** (currently unavailable), **Kraken** (public reference trades) and **Scoutbook** (opportunity feed). Integration alone does not establish that a route can deliver today.

```text
app/          Web UI, docs and API route handlers
server/       Quote engine, x402 checkout, worker, supplier adapters, ledger, HCS
lib/          Shared request understanding, capabilities and pricing helpers
scripts/      Worker, buyer agent, operator tools and test suite
```

## Run locally

Requires Node.js 22 and PostgreSQL.

```sh
npm ci
cp .env.example .env.local      # set DATABASE_URL, HEDERA_SELLER_ACCOUNT_ID, ORDER_ACCESS_SECRET
npm run db                      # optional: local embedded PostgreSQL
npm run dev                     # web app at http://localhost:3000
npm run worker                  # seller worker (separate terminal, holds the seller key)
npm test                        # test suite
```

Enable supplier routes with `TASKROUTE_RHIZO_TESTNET=true` (text work) and `TASKROUTE_VOUCH_FALLBACK=true` (multi-supplier market data). Deployment, worker operations, reconciliation and ledger publishing are covered in **[docs/OPERATIONS.md](docs/OPERATIONS.md)**.

## Hackathon

Built from scratch at **ETHGlobal Agentic Markets**, for the **Hedera: Most Profitable Agent** prize.
