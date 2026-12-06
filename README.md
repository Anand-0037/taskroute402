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

> Availability changes with worker and supplier health. Check [live status](https://taskroute402.0xpay.fun/api/readiness) before paying. A sourcing plan or quote preview is not a delivered order. The UGC video plan currently researches suppliers only; it cannot purchase and assemble a video.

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

Open **[taskroute402.0xpay.fun](https://taskroute402.0xpay.fun)**, connect a Hedera testnet wallet (WalletConnect or MetaMask), and try:

| Request | What TaskRoute does |
| --- | --- |
| `Write a short welcome note` | Subcontracts open-ended text work to an x402 LLM agent |
| `Explain how a Merkle tree works in simple terms` | Buys a short AI explanation |
| `Get a current BTC/USD market snapshot` | Checks approved supplier terms and buys an eligible source when checkout is available |
| `Check if BTC/USD is below $50,000 and buy confirmation only if Kraken meets the condition` | Makes a conditional purchase: it buys a second input only when the buyer's rule is met |
| `Get a BTC/USD market brief` | Chains two suppliers: a market snapshot, then an AI explanation of the checked facts |
| `Write a short welcome note, then translate it into Spanish` | Runs dependent steps, feeding the first output into the second purchase |
| `Find x402 endpoints for LLM inference` | Searches the Hedera x402 supplier directory for free, with CSV export |

Every quote shows the breakdown: supplier cost, operating cost, refund reserve and TaskRoute's contribution.

## For AI agents

Agents use the same API and checkout as the website. Discovery starts at [`/llms.txt`](https://taskroute402.0xpay.fun/llms.txt) and [`/openapi.json`](https://taskroute402.0xpay.fun/openapi.json).

```sh
# 1. Ask for a price, with no wallet needed
curl -s https://taskroute402.0xpay.fun/api/quote \
  -H 'Content-Type: application/json' \
  -d '{"task":"Give me 5 startup ideas for AI agents","network":"hedera:testnet"}'

# 2. Run the reference buyer agent: llms.txt → capabilities → quote → x402 challenge
npm run agent:buy -- --url https://taskroute402.0xpay.fun --max-hbar 0.2 --challenge "Give me 5 startup ideas for AI agents"

# 3. Pay with the agent's own Hedera key and poll for the result (see /docs#agent-client)
npm run agent:buy -- --url https://taskroute402.0xpay.fun --max-hbar 0.2 --pay --payment-file .local/order.json "Give me 5 startup ideas for AI agents"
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

## How TaskRoute earns its margin

Each quote is priced from live data. It is fixed once the buyer accepts it.

```text
buyer price = live supplier price
            + operating cost
            + refund-loss reserve (from recent orders)
            + contribution (the larger of 20% of delivery cost or 0.005 HBAR)
```

The seller worker buys only within the per-order supplier cap. It rechecks supplier terms right before paying and records every debit. The **[financial ledger](https://taskroute402.0xpay.fun/ledger)** reconciles buyer receipts, supplier costs, network fees and refunds against Hedera Mirror Node. It can publish a tamper-evident copy to the **Hedera Consensus Service**.

**On-chain example:** TaskRoute [received 0.02 test HBAR from a buyer](https://hashscan.io/testnet/transaction/1796402752.536938506) and [paid the Oracle7 agent 0.01 test HBAR](https://hashscan.io/testnet/transaction/1796402757.007328233) to deliver it.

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

Suppliers currently integrated: **Rhizo** (LLM text), **Oracle7** and **Vouch** (market data), **Kraken** (public reference trades) and **Scoutbook** (opportunity feed).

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
