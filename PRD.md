# x402 Service Platform — Product requirements

**Working product description · ETHGlobal Agentic Markets · From Scratch**  
**Event track:** Building from Scratch. **Target partner prize:** [Hedera Most Profitable Agent](https://ethglobal.com/events/agenticmarkets/prizes#hedera).

## 1. Product decision

A person or an independent AI agent submits a task, a deadline, a maximum price and, when relevant, the output format. The platform finds compatible x402 services and returns an all-in quote for the outcome. Once the buyer accepts and pays on Hedera, the platform buys the required inputs, runs the job and delivers the answer or artifact. The platform earns the difference between the sale and the costs it bears to deliver it.

The product has one main orchestrator and seller account. Customers create wallet-based accounts and use isolated workspaces for tasks, budgets, permissions, inputs and job history. An external agent can discover and order the same work through the platform's primary x402 endpoint. It can call the platform directly from its own runtime. The platform handles supplier selection, payment, execution and recovery behind that endpoint.

The buyer sees the platform's quote, what will be delivered, estimated turnaround, status and refund terms. Supplier names and routing details need only be shown where attribution, privacy disclosures or the agreement require them. A separate public directory lets humans and agents search for supported capabilities and see qualified listings. The platform is responsible for the order it sells.

The same request flow covers every approved capability. Coverage grows as routes are qualified. The public deployment is [TaskRoute 402](https://taskroute402.0xpay.fun). Keep the public name and canonical URL configurable. The [competitor note](#11-task402org-competitor-check) covers a similarly named x402 product.

### Procurement roadmap

- A buyer can request a one-time above/below USD threshold decision as part of a snapshot. The worker stores the agreed plan, validates the purchased result, and computes the comparison. It uses one paid supplier input. The conditional route uses Kraken for the first observation and buys Oracle7 only when the persisted buyer rule triggers. The worker, ledger and buyer CLI apply the same verification rule. Missing or incompatible observation times result in review. The optional market brief also supports two independently recorded supplier payments.
- Keep the USD snapshot as the verified checkout path. Quote each new order from the live supplier price, expected operating cost and observed refund loss. Leave the accepted price fixed.
- The local BTC/USD pilot compares eligible unsigned Oracle7 and Vouch quotes and selects the lowest estimated cost when the option is enabled. Vouch can share an upstream price source with Oracle7. It uses a separate test USDC cap and pins the provider before checkout. A prior controlled supplier purchase verified Vouch’s payload; a paid TaskRoute order using the integrated Vouch route remains unverified. Fallback is off by default, and any recorded payment attempt blocks automatic switching.
- Offer a BTC market context brief once both the price and sentiment suppliers have delivered independently. Track HBAR and test USDC expenses separately and use a documented conversion when quoting the combined job. A missing input makes the combined request unavailable before payment.

### Testnet implementation and release checks

The earlier v5 worker handled snapshot orders. Conditional procurement was introduced with protocol v6 and a release-matching gate. See the README for current deployment checks.

- The browser and external buyer CLI share checkout. The seller worker owns fulfillment and polls Hedera for interrupted settlements. It can spend only after verifying the original payment reference, amount, buyer and seller. Postgres gives concurrent workers a single claim on each order.
- BTC/USD snapshots use the approved Oracle7 route when it can issue a live quote. Conditional checkout requires compatible web and worker releases with matching commit SHAs. The receipt shows the result, retrieval time and available transaction links. Additional suppliers must deliver the same accepted output before the platform can offer automatic fallback.
- A fresh compatible worker heartbeat is required before checkout opens. A MetaMask payment intent is short-lived and bound to the paying wallet. Late or additional transfers require reconciliation, and an ambiguous supplier transaction retains its original reference.
- Before public judging, verify an independent buyer's paid order through the public flow. Reconcile buyer payment, supplier cost, refunded amounts, fees and operating costs over the demo period. Keep testnet transfers and controlled transactions out of any real-revenue total.
- The public financial audit commits a redacted, exact-byte SHA-256 export to a restricted Hedera testnet HCS topic. HashScan references show underlying payment evidence. The verifier hashes a visitor's selected file locally. Audit publishing stays outside checkout, and its fees are recorded separately from order contribution.

## 2. Users and access

| User | Entry point | What they can do |
| --- | --- | --- |
| Human buyer | Public website, then WalletConnect | Create a workspace by connecting a supported wallet and signing a login challenge. Search, submit tasks, accept quotes, pay and retrieve results. |
| External AI buyer | Public capability and search API, then the primary x402 order endpoint | Establish an account with a signed wallet challenge through its own signer. Receive the same quotes, payment requirements, status and deliverables as a human buyer. |
| Supplier or supplier agent | Public listing submission process | Submit its published x402 capability and payment metadata. It becomes purchasable once verified and approved. |
| Platform operator | Restricted operator controls | Manage accepted suppliers, risk limits, fulfillment and refunds without gaining access to customer wallet keys. |

A wallet connection or displayed address alone does not authenticate a customer. Sign a session challenge bound to the platform origin, wallet, network, unique nonce and expiration. Use WalletConnect for the website and a programmatic signature path for machine buyers. Keep login signatures and payment authorizations separate. The external agent does not need to open a browser or share its private key. Discovery is public. Creating paid orders, seeing private job content and downloading a buyer's files require the associated wallet or an explicitly scoped workspace permission. [Hedera WalletConnect](https://github.com/hashgraph/hedera-wallet-connect) · [HIP-820](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-820.md)

## 3. Discovery, ranking and live pricing

The current discovery slice reads both Hedera networks from Blocky402 and AMNT Bazaar. It adds Spread's operator manifest on testnet and unsigned Rhizo output-specific challenges. It keeps per-source status and merges corroborating offers, with a rolling network-specific snapshot in PostgreSQL. When a request cannot be fulfilled, the quote route can show matching same-network supplier leads next to the original task. Listing coverage and observed terms appear separately from checkout. Public Coinbase results did not honor the Hedera filter during verification, and x402scan documents Base and Solana coverage. These sources are not represented as Hedera coverage. Operator onboarding, schema indexing and execution of discovered suppliers remain separate implementation work.


1. **Ingest multiple sources.** Start with Coinbase's x402 Bazaar API, the Amnt Hedera Bazaar, and supplier-controlled OpenAPI or `/.well-known/x402` manifests. Support curated submissions when a supplier is missing from indexes. Keep each source and observation time. Follow pagination returned by the source, checkpoint progress, and detect repeated pages. A December 4 Coinbase check returned 20 rows when asked for one, so requested size alone cannot drive pagination. Treat third-party indexes as leads. Verify a candidate against the actual supplier route before purchase. [Coinbase Bazaar API](https://docs.cdp.coinbase.com/api-reference/v2/rest-api/x402-facilitator/browse-the-catalog) · [Amnt Hedera Bazaar](https://x402directory.com/docs/facilitator-api) · [x402scan discovery](https://github.com/Merit-Systems/x402scan/blob/main/docs/DISCOVERY.md)
2. **Normalize and deduplicate.** Identify a service by its origin, case-sensitive route, HTTP method or MCP tool name, and environment. Record supported inputs, outputs, asset and network, current payee when checked, status retrieval, applicable terms and last observations. Show whether a route is listed, quote-verified, delivery-observed, or paused. A listing count is neither a working-supplier count nor a settlement-network count.
3. **Filter before scoring.** Reject routes that miss the requested format, chain, permissions, deadline or hard budget. Rank eligible candidates by capability match, total cost, time to usable output and observed fulfillment reliability. Group routes by known operator so two routes at the same vendor do not count as independent fallbacks. Keep unknown reliability distinct from poor reliability.
4. **Quote from the route itself.** Use the endpoint's actual payment challenge for the permitted request to confirm the amount, network, asset, payee and conditions before signing. Listings and cached prices are indicative. If a supplier changes terms, rerank. Cover an increase within the broker's approved allowance or ask the buyer to accept a new quote before increasing the buyer's price. Use Hedera-supported suppliers for Hedera-only orders. Routes on other networks may be discoverable, while settlement on another network is a separate decision.
5. **Explain the buyer's options.** When routes genuinely differ, show the lowest eligible price, the faster option, or the option with stronger observed delivery history. Show the trade-off behind the recommended quote. A buyer may choose us over a lower-priced direct endpoint because our price includes compatible routing, result validation, recovery and refund handling. Measure whether our ranking improves completion, time and all-in cost against buying the cheapest eligible route directly. Record how often buyers choose the recommended quote and come back. [x402 HTTP transport](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md)

Publish approved capabilities from the same catalog used for quoting. The discovery requirements in section 10 specify what the website, machine clients and external registries receive. Label sponsored or first-party placements if introduced. Supplier ordering within the platform uses fit, cost and delivery evidence.

## 4. Routing memory and architecture

For a repeat request, look up a cached shortlist before querying external catalogs. Use deterministic filters plus keyword search in the first implementation. Store accepted schemas, capability tags, observed latency, known incompatibilities, current status and a bounded history of routing outcomes. Refresh metadata in the background and refresh a route on demand when the shortlist is stale or fails. A cache hit saves discovery calls. Every paid attempt still requires a fresh compatible supplier quote. Signed authorizations, wallet secrets, private briefs and customer artifacts stay outside shared memory.

Add semantic search when differently worded requests repeatedly miss useful capabilities. Supermemory is a candidate for workspace-scoped preferences and routing notes. Walrus is a candidate for durable storage of approved public snapshots or appropriately encrypted artifacts. Keep the searchable index and live price verification separate from blob storage. Keep any retention or deletion commitments compatible with the selected storage. Both services are planned options. [Supermemory container tags](https://github.com/supermemoryai/supermemory/blob/main/apps/docs/concepts/container-tags.mdx) · [Walrus data security](https://docs.wal.app/docs/data-security)

### Main architecture

Solid arrows show the first-release flow. Dotted arrows show planned integrations. The public catalog helps a buyer find a service. The quote, confirmed settlement and order state govern fulfillment.

```mermaid
flowchart TB
    subgraph Discovery["Public discovery"]
        Search["Google, Bing and AI search"] --> Site["Landing, capability pages and docs"]
        Directory["External x402 directory"] --> Agent["Independent buyer agent"]
        Agent --> Spec["Capability search API and OpenAPI"]
        Site --> Human["Human buyer"]
    end

    subgraph Supply["Supplier discovery and publishing"]
        Sources["Bazaar, Hedera directories and supplier manifests"] --> Import["Import, verify and approve routes"]
        Import --> Catalog["Capability catalog, route cache and supplier history"]
        Catalog --> Publish["Approved public capability data"]
    end

    Publish --> Site
    Publish --> Spec
    Publish -->|"Publish through a supported listing path"| Directory

    subgraph Commerce["Shared commerce backend"]
        Intake["Wallet authentication, task and quote API"] --> Router["Orchestrator ranks routes and checks supplier quotes"]
        Router -->|"Return expiring all-in quote"| Intake
        Intake -->|"Buyer approves quote and authorizes payment"| Checkout["Single paid order endpoint"]
        Checkout -->|"Confirmed settlement"| Orders["Durable order state and cost ledger"]
        Orders --> Worker["Seller worker with spend limits and payout signer"]
        Worker --> Validate["Validate result or recover the order"]
        Validate --> Result["Authenticated status and result retrieval"]
        Validate -->|"Delivery, retry or refund state"| Orders
    end

    Human -->|"WalletConnect"| Intake
    Agent -->|"Programmatic wallet signer"| Intake
    Catalog --> Router
    Router -->|"Live payment challenge"| Supplier["Approved x402 suppliers"]
    Checkout -->|"Buyer pays seller"| Hedera["Hedera settlement"]
    Worker -->|"Seller pays suppliers or refunds buyer"| Hedera
    Worker -->|"Paid supplier request"| Supplier
    Worker -->|"Reconciled cost and route outcome"| Orders
    Orders -->|"Approved reliability summary"| Catalog
    Result --> Human
    Result --> Agent

    Vault["Planned per-order vault"] -.-> Checkout
    Memory["Planned semantic routing memory"] -.-> Catalog
    Archive["Planned durable artifact storage"] -.-> Result
```

- **One source for public coverage.** The website, capability API and external listing metadata use the same approved capability record and stable ID. Publish supported formats, networks and availability from that record. Quotes and paid attempts obtain their own current payment terms.
- **One owner of order state.** The backend records the quote, settlement reference, each supplier attempt, delivery state and any refund under a durable order ID. A worker only acts on confirmed orders and resumes from saved state. The signer enforces the approved asset, payee and spend limit for each attempt.
- **A public/private boundary.** Keep private input, wallet-auth sessions, supplier authorization and artifacts in the protected order flow. Publish only approved metadata and scoped aggregate observations. Keep SEO and analytics tooling outside the payment and fulfillment path.
- **Stable interfaces for later additions.** New suppliers join through catalog records and adapters. New listing channels read the public capability data. If added, the vault changes checkout, semantic memory extends route selection, and durable storage changes artifact retention. All use the same quote and order lifecycle.

### Stack and runtime boundaries

| Component | First implementation |
| --- | --- |
| Website | **Next.js App Router, React and TypeScript.** Render the public landing page, catalog and integration docs on the server. Use client components for WalletConnect and interactive workspace controls. [Next.js server and client components](https://nextjs.org/docs/app/getting-started/server-and-client-components) |
| HTTP API | Use Node.js Next.js Route Handlers for the public OpenAPI-described discovery, quoting, x402 checkout and status endpoints. Both buyer surfaces call the same commerce logic. Keep the checkout request short and return an order ID for async processing. [Next.js Route Handlers and background jobs](https://nextjs.org/docs/app/guides/backend-for-frontend#background-jobs) |
| Durable state | Use PostgreSQL for quotes, orders, confirmed settlements, queued work, spend intents and ledger entries. Persist confirmation and enqueue the work in one database transaction after verifying the settlement reference. Repeated payment notifications or checkout retries must resolve to the same order. |
| Fulfillment | Run a separate Node.js/TypeScript worker from the same project. The worker holds the seller's signing access, claims confirmed work, pays approved suppliers and validates delivery. Store the intent before sending a payment. If a request times out after sending, reconcile the earlier attempt before risking another debit. |
| Hosting | Develop and test the web and worker processes locally. Deploy the Next.js website and short HTTP handlers on **Vercel** for the public demo. Run the fulfillment worker on a separate host that supports a persistent Node.js process. Select that provider when planning deployment. Keep environments separate and keep the seller's signing credentials on the worker host. [Vercel Functions limits](https://vercel.com/docs/functions/limitations) |

The first working slice is request, one fixed quote, confirmed Hedera payment, one paid compatible supplier call and a delivered result, with retries and the ledger checked along the way. Add a second independently selectable capability before broad catalog coverage. Use the same order and payment rules for both entry points.

## 5. Request to delivery

| Step | Required behavior |
| --- | --- |
| **Request** | Collect the task, input references, deadline, maximum price and expected output. Ask for clarification when a material requirement is missing. Return an honest availability response when there is no approved route. |
| **Quote** | Show one expiring all-in price per option, the outcome, expected time, payment asset, network and refund terms. The buyer can choose an option or walk away. Reserve seller capacity for the short checkout window and check the company's spend ceiling. |
| **Pay** | The buyer authorizes the selected quote through direct Hedera x402 checkout. Verify settlement and associate it with exactly one order. The primary paid endpoint can return an order ID for asynchronous work. While settlement is unclear, keep the order pending and withhold supplier spend. |
| **Execute** | The seller agent pays the approved upstream endpoints from its own capped operating float. Use each endpoint's declared prepayment or post-execution flow. Bound retries and preserve progress. Validate the response against the requested format and acceptance rules. |
| **Deliver** | Return the answer or an authenticated artifact link from the platform. The buyer can reopen the same order and retrieve its output without another charge. A limited status endpoint lets machine clients poll async work. |
| **Resolve failures** | Continue with a compatible fallback inside the deadline and reserve, offer revised terms for the buyer to accept, or refund a failed order. Its current state and next step are visible to both human and machine clients. |

## 6. Pricing, failure handling and supplier history

The seller's contribution is earned buyer revenue after refunds, less supplier charges, inference, compute, payment fees the seller bears, rework and support. Quote from the maximum authorized cost and required contribution. Count unsuccessful supplier calls when they were paid. Keep initial float, customer advances, earned revenue, outstanding obligations and spendable balance separate. The broker absorbs failures within its quote and funds refunds from its own reserves. If those reserves cannot cover a new order, it declines or reprices before charging.

| Failure | Buyer-visible and financial outcome |
| --- | --- |
| Catalog price is stale or provider is down | Try a refreshed compatible option. Honor an accepted quote or offer a refund if the job cannot be delivered. |
| Supplier payment times out | Reconcile the original attempt before paying again. Hold the reserve while the outcome remains unknown. |
| Paid supplier result fails validation | Try a bounded retry or a compatible fallback. Keep the charged fee in the job's costs until any supplier refund clears. |
| Deadline cannot be met | Offer a revised deadline or refund according to the order terms. The buyer approves revised terms. |
| Checkout or result retrieval repeats | Reuse the accepted quote, order and payment reference. Reopening the result does not create another debit. |

Keep an internal supplier record tied to the verified endpoint and its declared payout wallet. Use observed outcomes such as paid with no result, wrong output, late response or unresolved refund. Temporarily exclude routes when justified, and record why they were excluded and when they can be tested again. A shared lookup or ENS name is a later option. Publish only factual, attributable service statistics with dates, sample sizes and a way for the operator to correct mistakes. One unexplained incident is insufficient for a public wallet accusation. [ENS agent endpoint records](https://docs.ens.domains/ensip/26/)

### First routed job and recovery rules

The first routing milestone is one on-demand BTC/USD snapshot for a buyer's price alert. The output includes the pair, price, source, and market observation time when the supplier provides it. Record retrieval time separately. A route without a verified observation timestamp cannot satisfy a maximum data-age requirement. A buyer who accepts retrieval time alone can still receive a labeled snapshot. An independent buyer's willingness to pay for this job remains unverified.

- **Verify eligibility before ranking.** Store approved operators and check each route's fresh HTTP 402 offer, network, asset, payee, available balance, output contract and deadline. Count independent operators separately from aliases. Rank eligible routes by the cost of a usable answer, including paid failures, then use observed latency and validation success to break close choices or exclude degraded routes. Keep the sample count alongside each observation. [OpenRouter provider selection](https://github.com/OpenRouterTeam/docs/blob/main/guides/routing/provider-selection.mdx) · [Turnstile spending mandates](https://ignaciopastorsanchez.com/blog/turnstile-overview)
- **Reserve the cost of recovery when quoting.** Cover the primary attempt, at most one paid fallback, and fees within a fixed spend cap. Keep balances and commitments in their original assets. If the buyer and supplier assets differ, use a timestamped, conservative conversion for the revenue and contribution estimate and keep the native-asset ledger. Return an unavailable result before charging if the promised recovery or margin cannot be supported.
- **Treat uncertain payments as committed.** Save the supplier attempt and its transaction reference before submission. A failure before signing may switch immediately. After submission, reconcile settlement and recover the original output where supported. A settled charge with an unusable result stays in the ledger. Switch only after reconciliation establishes the cost and the fallback fits the remaining time and money. If the order misses its deadline, process the buyer refund separately and continue reconciling any outstanding supplier cost. Use one buyer order and payment ref across all attempts. [AWS retry guidance](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) · [Vouch outcome and retry docs](https://www.vouchagents.com/docs)
- **Show the reason and the result.** Give the buyer one quote and one order status. The status shows when delivery switches suppliers, when verification is pending, or when a refund starts. Keep operator-level attempt and cost details in the order ledger. Recovery and verification already exist in other products. Compare the delivered outcome against buying directly from the cheapest eligible supplier and against a public BTC feed. Measure delivery rate, elapsed time, buyer price, and contribution across success and failure cases.

Oracle7 and Vouch both accepted live Hedera testnet x402 payments in controlled tests. Vouch returned a BTC/USD result with five source retrieval timestamps. Its public receipt verifies against the Hedera Consensus Service record. The observed Vouch call paid Oracle7 for one input, and both services use Blocky402. Vouch can be considered for a multi-source snapshot. An outage fallback requires evidence that the alternate can deliver when the primary is unavailable. [Vouch payment](https://hashscan.io/testnet/transaction/1796406050.074936104) · [Vouch receipt](https://usevouch.fly.dev/v1/receipt/e8605851-b553-4f5f-9f52-7b37431f205e) · [Vouch upstream payment](https://hashscan.io/testnet/transaction/1796406047.490248033)

**First buyer pilot.** Use an opt-in order with an independent team that already has an agent workflow. Capture one task they need this week, its deadline and measurable acceptance criterion, and their maximum price. Offer a fixed quote after qualifying the supplier output and reserving the maximum delivery cost. Start with the BTC/USD snapshot only if the buyer brings that need.

**Acceptance.** Exercise a successful primary order, a successful fallback order, and an order that refunds when neither route qualifies. Also exercise an ambiguous supplier payment and retry the same buyer request. Record whether each result met the output contract, count actual upstream debits, and verify the ledger against Hedera. Require one independent buyer to accept a real quote before treating the pilot as demand evidence.

### Margin and failure rules shared by paid capabilities

Use the same path for a snapshot, threshold decision, text job or multi-input brief. The capability defines the deliverable, hard requirements, eligible routes, validation and maximum supplier cost. The commerce layer owns the quote, buyer settlement, seller reserve and refund. Each new capability must pass this path with its own inputs and evidence before it can accept a payment.

| When | TaskRoute decision |
| --- | --- |
| No supplier can satisfy a hard requirement | Explain the missing requirement before charging. Offer a narrower job only as a separate buyer choice. A price's retrieval time cannot satisfy a market-age guarantee. |
| Catalog record exists but the live challenge differs | Check network, asset, payee and bounded cost from the live 402 terms. A catalog listing cannot authorize spend. An expired, changed or ineligible quote cannot be used. |
| Profitable delivery exceeds the buyer's cap, or seller cannot cover existing commitments | Decline before charging. Price from capped input spend, configured operating cost, expected refund losses per successful delivery, and the minimum contribution. Reserve supplier spend and potential refunds separately from the margin calculation. Exclude routes whose required payment asset is already committed. Recheck current operating costs against the saved refund allowance and minimum contribution before authorizing payment. |
| Buyer or supplier payment response is lost | Retain the original attempt and reconcile the same transaction. Do not repeat a charge or switch suppliers while either settlement is unknown. |
| A paid input fails validation or delivery runs out of time | Record any settled supplier spend and seller fees. Return the verified refund under the order terms. Any future same-outcome fallback must fit the remaining deadline and spend cap after reconciliation. |
| Order is delivered or refunded | Reconcile the full order with HashScan and calculate earned receipts minus supplier debits and seller-paid fees. A returned buyer payment contributes no earned receipts. Keep operating expenses, mixed-asset inputs and unmatched payments visible separately. |

OpenRouter filters on capability and customer requirements before ranking providers. PayAI documents a distinct unresolved settlement state with recovery of the original payment, and Coinbase Bazaar publishes cached listings with structured metadata. Task402 publicly describes routing by quality and cost, plus verified delivery. TaskRoute's commercial test is whether it can sell one fixed outcome, pay suppliers from its own Hedera account and show the costs it absorbed on failed work. [OpenRouter provider routing](https://openrouter.ai/docs/guides/routing/provider-selection) · [PayAI error model](https://payai.network/developers) · [Coinbase Bazaar](https://docs.cdp.coinbase.com/api-reference/v2/rest-api/x402-facilitator/browse-the-catalog) · [Task402](https://task402.org/)

## 7. Planned small Hedera order vault

Direct Hedera x402 is the required checkout. A separate per-order vault is planned for buyers who want funds held pending acceptance. The quote explicitly selects full funding or a partial deposit. **A 50% deposit is an option, not a default.** If enabled, display the fixed amount now, the amount remaining, and the conditions for delivery, acceptance, and refund before funding. Store amounts in the asset's smallest unit and define rounding once in the quote.

- A buyer funds the exact quoted asset into an order-specific vault balance. Bind the order ID, buyer, fixed seller payout address, asset, amount, and deadlines. Customer funds remain locked during fulfillment. The seller pays suppliers from its separate, capped operating float. A seller bond is a separate requirement only if refund protection needs it.
- The buyer can inspect the result under the order terms and explicitly accept it. A full-deposit order may release on acceptance. With a partial deposit, the buyer must explicitly fund the remainder before settlement of the full price and unrestricted handoff. The policy must handle a buyer declining the balance or taking no action.
- Fix the timeout and failure outcome in the order, with any published dispute rule in the same quote. Anyone may trigger an eligible timeout transaction for the predeclared recipient. The passage of time alone moves no funds. Release and refund are mutually exclusive and can finalize once. Exclude pooled spending, arbitrary withdrawals and direct supplier calls from the first vault.
- The vault has no role in required checkout. Use a dedicated Hedera contract funding call if this option is built. The native x402 `cryptoTransfer` flow and a vault deposit are different payment flows. `transferExecutor` is a facilitator-admitted contract spending path, not a requirement for checkout or escrow. Consider it only after proving support for the deployed executor. [Hedera x402 exact scheme](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md) · [Blocky402 API](https://blocky402.com/docs/api-reference/)

## 8. Website and first-release acceptance

The website has a real product landing page explaining the task-to-result service, a clear connect-wallet action, a public capability search, and the working workspace. The workspace covers request, quote comparison, checkout, progress, result retrieval and refund status. Developer discovery and calling instructions are reachable from the same site. Design polish supports those actions. The page and workspace are shared across use cases.

- Use a clear product hero and light lavender surfaces with guava-green actions. The navbar links to capabilities, the order process, and the agent entry point. Connect Wallet is directly available.
- Accept open-ended task text together with a deadline and maximum price. Start the form empty. Return available matches or a clear unsupported response. The product has one normal entry point for customers and judges, with no preset job, demo mode, or demo navigation.
- A human with WalletConnect and a separately built agent with its own signer can each place an order through the same service. No personal wallet secret enters the platform.
- At least two distinct live capability routes can be discovered and selected through the same intake. A cheaper incompatible route is excluded, and an unsupported request receives a clear response before money moves.
- A repeated request uses saved routing data, but any supplier spend still uses a fresh eligible quote. The buyer can see why the recommended price meets the constraints.
- An end-to-end order shows an independent buyer's completed-job payment, one genuine supplier payment by the seller account, and a usable result. The demo-period revenue and cost ledger can reconcile the Hedera transfers through HashScan. Test flows and builder-funded payments remain outside external revenue. [Hedera prize rules](https://ethglobal.com/events/agenticmarkets/prizes/hedera)
- A simulated or observed outage exercises rerouting, reconciliation or refund. A replay of the same order does not create another buyer charge or repeat a supplier debit for the same attempt. Distinct, approved supplier purchases and bounded fallbacks have their own recorded costs. Two customer workspaces cannot read one another's files.
- The platform can resume or return a prior job's result through the normal website and machine interfaces. Escrow, semantic memory, Walrus, public supplier reputation and ENS remain planned extensions to the same lifecycle.

## 9. Later positioning and expansion

For the future README, describe the product as a single x402 service endpoint for people and autonomous agents. Buyers can discover capabilities, compare all-in quotes, pay on Hedera, and receive results from a platform that owns delivery. Suppliers can join the directory. As completed orders reveal demand and costs, the platform can publish its own compatible services and rank them under the same rules.

Current evidence includes local testnet buyer checkout, paid Oracle7 fulfillment, a separate paid Vouch sample, and reconciled transaction evidence. Multi-supplier recovery and an independent paid order remain unverified.

This PRD covers product behavior and technical direction. The brand and domain, demo, README publication, contract deployment and any real spending are separate decisions.

## 10. Search and agent discovery requirements

### 10.1 Google and web search

- **Map queries to pages a buyer can use.** Make the homepage answer what the service buys, who can use it, how Hedera payment works and how to start. Add stable pages for approved capabilities and developer intent, for example `/capabilities/<slug>` and `/developers/x402`. Choose a few concrete query themes, such as “x402 service directory,” “buy x402 services on Hedera,” and “x402 API for autonomous agents.” Treat them as hypotheses until Search Console or actual buyer requests show demand. Target top-three visibility for relevant queries over time. Launch acceptance is based on pages and conversion flows we can verify.
- **Give each indexed page a reason to exist.** Describe the exact outcome, accepted inputs, output formats, price basis and freshness, delivery limits, and refund terms. Include a working request example and a representative output with permission. Publish original integration walkthroughs and direct-versus-managed comparisons only where we can reproduce the results and disclose the conditions. Curate imported data into useful pages. Keep duplicate filters, thin supplier listings and bulk keyword variants out of the index. Avoid doorway pages, keyword stuffing, purchased links and fabricated reviews. [Google SEO Starter Guide](https://developers.google.com/search/docs/fundamentals/seo-starter-guide) · [Google Search spam policies](https://developers.google.com/search/docs/essentials/spam-policies)
- **Make the site crawlable without a wallet or JavaScript.** Return usable server-rendered HTML on public pages, with descriptive titles, H1s, descriptions, accessible links, relevant image alt text, and an obvious path from the landing page to docs and capabilities. Serve HTTPS, use one canonical public hostname and URL per page, redirect changed URLs to their closest equivalent, and return real 404 or 410 responses for removed content without a replacement. Keep the XML sitemap limited to public, canonical, indexable URLs returning 200, with truthful modification dates. Exclude staging by access control. Protect workspace data and files with authorization. Use `noindex` on exposed utility pages as appropriate and allow crawlers to see that directive. [Google canonicalization](https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls) · [Robots directives](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)
- **Make results legible and the mobile site fast.** Use JSON-LD for supported types where the visible page qualifies, such as Organization and BreadcrumbList. Validate with Rich Results Test where applicable. Use Open Graph previews for sharing. Keep public pages lightweight and load wallet tooling when needed. Target mobile field metrics at the 75th percentile of LCP ≤ 2.5 seconds, INP ≤ 200 milliseconds and CLS ≤ 0.1. Use lab data for regression checks while field data is sparse. [Google structured data](https://developers.google.com/search/docs/appearance/structured-data/intro-structured-data) · [Core Web Vitals](https://developers.google.com/search/docs/appearance/core-web-vitals)
- **Earn references and keep pages current.** Publish developer examples others can reuse and link to. Once approved to publish, pursue relevant links from genuine integrations, supplier documentation and community guides. Review query and landing-page data weekly. Fix wrong canonicals, stale claims, broken links and low-click results with relevant impressions. Use Search Console for Google and Bing Webmaster Tools for Bing. IndexNow is an optional way to notify participating engines about changed URLs. [Search Console](https://search.google.com/search-console/about) · [IndexNow documentation](https://www.indexnow.org/documentation)

### 10.2 AI answer engines

- Write public pages so a search assistant can accurately cite and summarize them. Put the answer near the relevant heading. State supported chains and assets, price context, freshness, compatibility, recovery terms and known limitations in plain HTML. Link each claim to the relevant docs, terms or reproducible example. Use one platform name and canonical URL across the website, docs and directory profiles.
- Make explicit crawler choices for public discovery and for training. Review the CDN and bot rules against verified crawler traffic. OpenAI documents separate controls for `OAI-SearchBot` and `GPTBot`. For Google's AI search features, use the same crawlable, useful public pages as core Google Search. A maintained `/llms.txt` can be an optional docs index for clients that use it. Google says its Search systems ignore it. [OpenAI crawler controls](https://developers.openai.com/api/docs/bots) · [Google AI search guidance](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide)
- Track a small recurring prompt set for category recommendations, competitor comparisons and integration questions. Record whether the assistant cites the correct page and gets network, price basis and checkout requirements right. Track attributable referrals and qualified quotes when observable. Keep unattributed sessions unattributed and report visibility as sampled.

### 10.3 Autonomous agent discovery and selection

- **Publish a usable machine contract.** Provide public capability search and an OpenAPI description linked from the website, with versioned operations, examples, input and output schemas, pagination, auth requirements, supported chains and assets, and the current quote workflow. Use stable capability IDs and typed errors so an agent can recover from an unsupported request, expired quote, pending payment or temporary failure. Include how to retrieve async results without another payment. [OpenAPI specification](https://spec.openapis.org/oas/latest.html)
- **Return the facts an agent can decide on.** Include format and deadline fit, availability, price range with a timestamp where known, live quote amount and expiry, and the result and refund terms. Let an agent compare eligible options without signing a payment. Version the response and keep the paid order endpoint authoritative for settlement requirements. Publish observed turnaround and delivery rates only with their period and sample size.
- **Get discovered where buyers already look.** Publish the platform's own x402 service in directories whose facilitator or listing process supports the actual route and payment network. Check that an independent client can retrieve the listing and follow it through to a valid quote. Treat directory acceptance as channel-specific. Add MCP or ENS discovery later if an actual client uses that path, with the same quote and order service underneath. [Coinbase x402 service discovery](https://docs.cdp.coinbase.com/x402/buyer/discover-services)
- **Win selection by delivering better.** Compare our quote against the cheapest compatible direct service on the same request. Record all-in price, time to usable output, completion, fallback or refund, and seller contribution. The buyer sees the relevant differences. The platform earns repeat orders when coordination and recovery are worth the markup.

### 10.4 Launch checks and measures

- **Public web.** Representative landing, capability and docs pages return useful HTML without login or hydration. Check titles, links, robots directives, canonicals, mobile layout, structured data and sitemap membership. Verify that public URLs cannot expose private orders or artifacts. Connect live search dashboards after the production domain is chosen.
- **Machine buyer.** Starting at the public docs or a supported external listing, an independently implemented client can discover two approved capabilities, find the right format and network, request a quote without payment, and call the documented order and result endpoints. Unsupported and stale routes return an actionable response. Verify that the API, public page and directory describe the same service and current payment network.
- **Business outcome.** Measure impressions and clicks per priority query, assistant citations and referrals where visible, and the funnel from discovery to quote, settled order, usable delivery and repeat purchase. Review contribution and refunds by acquisition source where attribution is available. Prioritize pages and integrations that lead to successful, profitable orders.

## 11. Task402.org competitor check

Observed on December 4, 2026: the external [task402.org](https://task402.org/) presents **Task402** as an agent subtask router with x402 settlement, delivery verification and cheapest-reliable routing. Its public entry point leads to [Google-only sign-in](https://task402.org/login). The user confirmed that this is a comparison site, not this project's deployment.

- **Positioning and name:** Its site describes cheapest-route and post-delivery settlement. Our positioning is a fixed buyer price with seller-funded procurement after confirmed Hedera checkout and seller responsibility for failed fulfillment. The similarity between **TaskRoute 402** and **Task402** is a reason to check Routend before launch. Demonstrate the product difference in the first request-to-result flow.
- **Working entry point:** Its public page shows marketing and example CLI commands, while the visible Get started path is Google sign-in. Our first screen should expose a real buyer request and quote; an independent agent should be able to discover and call our documented interface without copying this site's example commands or integration claims.
- **Discovery opportunity:** On this observation, its `/robots.txt`, `/sitemap.xml`, `/llms.txt`, `/openapi.json` and `/.well-known/x402.json` each returned the same 857-byte HTML app shell with HTTP 200, rather than their named document types. Our public pages and machine contract should return real resources with the correct content type and status as section 10 requires.
- **Evidence limit:** No public paid order, supplier payment, result or margin was verified from the comparison site. Do not claim it lacks those private capabilities; use our own observable completed order as the competitive proof.
