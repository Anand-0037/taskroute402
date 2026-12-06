import { scoutbookFeed } from "@/lib/scoutbook-task";
import { evmIntentMessage } from "@/lib/evm-checkout";
import Link from "next/link";
import { apiExamples, examplePreview, previewCommand, publicTaskRouteUrl } from "@/lib/api-examples";
import { conditionalMarket, marketSnapshot } from "@/lib/capabilities";
import { pageMetadata } from "@/lib/site";
import { CheckoutGuide } from "./checkout-guide";
import styles from "./docs.module.css";

function EndpointExample({ example }: {
  example: { request: string; response: string; error: string; retry?: string; settled?: string };
}) {
  return (
    <details className="endpoint-example">
      <summary>Request and response examples</summary>
      <h4>Request</h4>
      <pre><code>{example.request}</code></pre>
      <h4>Example response</h4>
      <pre><code>{example.response}</code></pre>
      {example.retry && <><h4>Submit or resume the same payment</h4><pre><code>{example.retry}</code></pre></>}
      {example.settled && <><h4>Example order access response</h4><pre><code>{example.settled}</code></pre></>}
      <h4>If the request fails</h4>
      {example.error.includes("\n") ? <pre><code>{example.error}</code></pre> : <p>{example.error}</p>}
    </details>
  );
}

export const metadata = pageMetadata(
  "/docs",
  "Hedera x402 API documentation | TaskRoute 402",
  "Integrate TaskRoute on Hedera testnet. Get a fixed quote, sign a native x402 payment or use MetaMask, and retrieve your result and HashScan links.",
);

export default function DocsPage() {
  return (
    <>
      <a className="skip-link" href="#quickstart">Skip to quickstart</a>
      <header className={styles.masthead}>
        <div className={styles.mastheadInner}>
          <Link className="text-link" href="/">← TaskRoute 402</Link>
          <h1>TaskRoute documentation</h1>
          <p>Place an order from your browser, or connect your agent to the x402 API.</p>
        </div>
      </header>
      <main className={styles.layout}>
        <aside className={styles.contents}>
          <nav aria-label="On this page">
            <p>On this page</p>
            <ul>
              <li><a href="#quickstart">Try without a wallet</a></li>
              <li><a href="#browser-checkout">Wallet and checkout</a></li>
              <li><a href="#catalog">Supplier catalog</a></li>
              <li><a href="#agent-client">Agent client</a></li>
              <li><a href="#api-reference">API reference</a></li>
              <li><a href="#financial-ledger">Financial ledger</a></li>
            </ul>
          </nav>
        </aside>
        <article className={styles.article}>
          <section aria-labelledby="quickstart">
            <h2 id="quickstart">Try TaskRoute without a wallet</h2>
            <p><Link href={conditionalMarket.page}>See when TaskRoute would buy a second reading</Link> or
              run this unsigned testnet price check. The example decision uses sample prices.</p>
            <pre><code>{previewCommand}</code></pre>
            <p>Example fields from a price preview. Live prices and availability can change.</p>
            <pre><code>{JSON.stringify(examplePreview, null, 2)}</code></pre>
            <p>If the capability says <code>preview_only</code>, stop before checkout. A payable response includes
              an unexpired <code>quote</code>. If the supplier is unavailable, the API can return <code>unavailable</code>.</p>
          </section>
          <CheckoutGuide />

          <h2 id="catalog">Find x402 suppliers</h2>
          <p><Link href="/capabilities/x402-directory#catalog-search-title">Open supplier search</Link> to look up Hedera x402 offers or export CSV. Search queries can use either Hedera network. Results show all connected sources that responded, advertised terms, and separately labeled unsigned supplier quotes.
            The export does not need a wallet, budget, or payment.</p>

          {process.env.TASKROUTE_RHIZO_TESTNET === "true" && <>
            <h2>Order a Rhizo chat answer</h2>
            <p>Enter a task beginning with <code>Ask Rhizo:</code>. The quote checks a public sample, and TaskRoute
              shares the actual prompt with Rhizo after buyer settlement. The fixed price covers a supplier spend cap of 0.08 test HBAR. If Rhizo quotes above this cap for the paid prompt, TaskRoute skips the purchase and the order enters refund handling. Keep confidential details out of the prompt.</p>
            <p>For a two-supplier order, enter <code>Get a BTC/USD market brief</code>. TaskRoute buys and checks an Oracle7 snapshot before sharing its checked facts with Rhizo for a short explanation. An order delivers only after both purchases and both outputs are verified. Its private receipt includes both supplier transactions.</p>
            <p>The worker erases the prompt from unused quotes after expiry. A prepared MetaMask quote keeps its prompt until the delivery deadline so TaskRoute can recover a timely payment. Paid or pending orders are retained for fulfillment and reconciliation.</p>
          </>}

          <h2 id="agent-client">Run the agent client</h2>
          <p>From a TaskRoute checkout with dependencies installed, run this command against your TaskRoute origin. It starts at <a href="/llms.txt">/llms.txt</a>, reads the capability API and requests a quote. The default command does not sign or pay.</p>
          <pre><code>{`npm run agent:buy -- --url ${publicTaskRouteUrl} --max-hbar 0.05 "${marketSnapshot.exampleTask}"`}</code></pre>
          <p>Use <code>--plan</code> to review an unfamiliar task before asking for a quote. The client prints the proposed capability and task, or a question to clarify the request. It stops before quoting or opening checkout.</p>
          <pre><code>{'npm run agent:buy -- --plan "What is Bitcoin worth right now?"'}</code></pre>
          <p>To allow Groq or Gemini to interpret a public or non-sensitive task, add <code>--allow-external-planning</code>. Review the result, then pass the approved <code>plan.task</code> and <code>plan.capabilityId</code> to the quote command separately.</p>
          <p>When checkout is paused, the quote-only client prints the supported task’s estimate and the reason payment is unavailable. Market brief receipts include both confirmed supplier debit references and their amounts.</p>
          <p>For supplier search, CSV export, and the Hedera network fee rate, pass the free capability ID. The client prints JSON and needs no budget or wallet.</p>
          <pre><code>{'npm run agent:buy -- --capability x402-directory "Find x402 services for inference"\n' +
            'npm run agent:buy -- --capability x402-directory --network hedera:mainnet "Export Hedera x402 directory as CSV"\n' +
            'npm run agent:buy -- --capability network-exchange-rate "Show the Hedera network exchange rate"'}</code></pre>
          <p>Add <code>--challenge</code> with <code>HEDERA_BUYER_ACCOUNT_ID</code> configured to verify the unsigned x402 challenge. To pay, use a funded testnet-only buyer and set <code>HEDERA_BUYER_PRIVATE_KEY</code>, <code>HEDERA_SELLER_ACCOUNT_ID</code>, and <code>HEDERA_X402_FEE_PAYER_ACCOUNT_ID</code> in a private local environment file at <code>.local/agent-buyer.env</code>. Verify the seller and fee payer separately before pinning them.</p>
          <pre><code>{'npm run agent:buy -- --url http://127.0.0.1:3000 --max-hbar 0.05 --pay --payment-file .local/eth-pilot.json "' + marketSnapshot.exampleTask + '"'}</code></pre>
          <p>The client saves the signed payment before submission. After an interrupted response, rerun the same command with the same file to send the original signature. For a new order, choose a new payment file. Keep payment and receipt files private. Once you have an order receipt, use <code>--receipt .local/order-&lt;ID&gt;.json</code> with the original <code>--url</code> to check delivery without paying. You can also import a receipt from the agent client in the browser on the same origin.</p>

          <h2 id="api-reference">API reference</h2>
          <p className={styles.resources}><a href="/openapi.json">OpenAPI contract</a><a href="/api/capabilities">Capabilities response</a><a href="/llms.txt">Assistant integration guide</a></p>
          <p>Discover the capability, request a quote, and follow its checkout path. Use the same original signed payment if the response is interrupted. Once checkout returns an access token, poll the order with that token.</p>
          <p>Set <code>TASKROUTE_URL</code> to your TaskRoute origin without a trailing slash. Use IDs and terms from live responses. The response values below are illustrative. Payment submission requires a signed transaction or the reference to a transfer you already sent.</p>
          <pre><code>{'export TASKROUTE_URL="' + publicTaskRouteUrl + '"'}</code></pre>
          <nav className={styles.endpointLinks} aria-label="API endpoints">
            <ul>
              <li><a href="#capabilities">GET /api/capabilities</a></li>
              <li><a href="#quote">POST /api/quote</a></li>
              <li><a href="#native-checkout">POST /api/checkout/{"{id}"}</a></li>
              <li><a href="#metamask">POST /api/checkout/{"{id}"}/evm</a></li>
              <li><a href="#order">GET /api/orders/{"{id}"}</a></li>
              <li><a href="#transaction">GET /api/transactions/{"{id}"}</a></li>
            </ul>
          </nav>

          <h3 id="capabilities">GET /api/capabilities</h3>
          <p>Public discovery. Returns <code>network</code>, <code>currency</code>, <code>quoteEndpoint</code>, and <code>capabilities</code>. Each capability lists its networks, payment requirements and current <code>availability</code>. <code>quote_required</code> means checkout infrastructure is ready, but a fresh quote must still confirm supplier availability and price. <code>preview_only</code> cannot accept payment; <code>free_lookup</code> needs no wallet. The top-level network is the default, and the networks array lists supported request networks.</p>

          <EndpointExample example={apiExamples.capabilities} />
          <p>Pass <code>network: &quot;hedera:mainnet&quot;</code> to <code>POST /api/quote</code> for a free directory export or network exchange rate. Requests without a network default to testnet. Market snapshot checkout uses test HBAR.</p>

          <h3 id="quote">POST /api/quote</h3>
          <p>Send one <code>task</code> of 2–1,500 characters. For a payable testnet quote, include <code>maxPrice</code> as a positive decimal string with up to eight decimal places and <code>deadline</code> set to <code>asap</code>, <code>hour</code>, <code>today</code>, or <code>tomorrow</code>. These mean 15 minutes, 1 hour, 8 hours, or 24 hours from the quote. Omit the budget for a price estimate. Free lookups need only the task and network. Quote bodies are limited to 16 KiB. If the API returns 429, wait for the number of seconds in <code>Retry-After</code> before checking again.</p>
          <p>One request can combine up to four independent free lookups on the same network. For example, ask
            &ldquo;Show the Hedera fee conversion on Mainnet and export the x402 directory as CSV.&rdquo;
            The response has <code>kind: &quot;combined&quot;</code>, one entry per requested step in <code>results</code>,
            and <code>complete: false</code> if any step failed or returned partial data. No wallet is required.</p>
          <p>To order a paid result with free lookups on Hedera Testnet, ask
            &ldquo;Show the Hedera network fee conversion, then write a short welcome note.&rdquo;
            A <code>mixed-work</code> quote includes the whole request and reserves a supplier cost only for the paid step.
            TaskRoute runs the lookups after buyer settlement and before paying a supplier.
            The private receipt contains the paid output and <code>result.lookupResults</code>.
            Catalog lookups include a CSV and label partial source coverage.</p>
          <p>On Hedera Testnet, request two supported paid outputs in one task, for example
            &ldquo;Write a short welcome note, then translate it into Spanish.&rdquo;
            TaskRoute quotes both outputs as <code>composed-work</code> under one price. The private receipt reports each
            supplier payment and returns one completed result once both steps are verified.
            A receipt step marked <code>inputSource: &quot;prior_text&quot;</code> transforms the verified first text result.
            TaskRoute checks that the complete text fits the supplier input limit before buying the second step.
            Confirm <code>paidComposition.availability</code> on the capabilities endpoint before attempting checkout.</p>
          <p>For Scoutbook and Rhizo in one order, ask &ldquo;Find open crypto contests and bounties, then summarize the shortlist
            in two sentences.&rdquo; The worker waits for confirmation of the Scoutbook debit before sharing up to three public
            titles and dates with Rhizo. The private receipt includes the original listing links and the summary. Check both
            <code> paidComposition.availability</code> and the Scoutbook capability before attempting checkout.</p>
          <p>A purchasable <code>matched</code> response includes <code>quote.id</code>, <code>amount</code>, <code>currency</code>, <code>network</code>, <code>expiresAt</code>, <code>deliveryDeadline</code>, and <code>checkoutPath</code>. Set <code>QUOTE_ID</code> to <code>quote.id</code> and <code>HEDERA_ACCOUNT_ID</code> to your numeric testnet account. If a Mainnet task returns <code>requiresTestnetConfirmation: true</code>, ask the buyer before resending the original task, budget, deadline and Mainnet network with <code>confirmTestnet: true</code>. This checks a Testnet price. A matched response without <code>quote</code> gives a non-payable <code>estimatedTotal</code> in test HBAR. A <code>clarify</code> response asks for missing information. If it includes <code>alternatives</code>, choose one and resubmit its task without a budget for a free check. <code>budget</code> and <code>unavailable</code> responses also stop checkout. Check <code>kind</code> before continuing. HTTP 400 indicates invalid input, and 503 means a live quote could not be prepared.</p>

          <p>An <code>unavailable</code> response can include <code>supplierDiscovery</code> for steps identified in the original task.
            It searches indexed listings on the requested network and can report partial coverage. A listing is a supplier lead.
            Wait for a separate payable quote from TaskRoute before starting checkout.</p>
          <p><Link href={scoutbookFeed.page}>Crypto contests and bounties</Link> uses a shared Scoutbook feed. The result includes
            up to five entries with upcoming reported deadlines and original listing links. TaskRoute keeps the brief local
            and offers a price preview when Scoutbook checkout is disabled.</p>
          <p>For a one-time decision, ask whether a supported asset is above or below a USD threshold. The quote lists
            the work and the evaluated supplier routes. The receipt gives the answer from the purchased snapshot.
            If the fulfillment worker is unavailable, a quote preview never includes a checkout link.</p>
          <p><Link href={conditionalMarket.page}>Conditional BTC/USD verification</Link> quotes both branches under one fixed price.
            Its <code>conditionalPolicy</code> gives the strict above or below rule. A timestamped Kraken trade determines whether TaskRoute buys Oracle7.
            Read <code>conditionalReceipt</code> on the order to distinguish a skipped purchase, a confirmed debit, and a result that needs review.</p>
          <EndpointExample example={apiExamples.quote} />

          <h3 id="native-checkout">POST /api/checkout/{"{id}"} · native x402</h3>
          <ol>
            <li>POST <code>{"{\"accountId\":\"0.0.1234\"}"}</code> using your own numeric Hedera testnet account. HTTP 402 returns the base64 JSON challenge in <code>PAYMENT-REQUIRED</code>.</li>
            <li>Use the challenge’s native HBAR <code>exact</code> requirements, including its amount, recipient, fee payer, and resource URL. Set the transfer memo to <code>taskroute:&lt;quote ID&gt;</code>. Sign with your wallet and POST the same body with the encoded x402 payload in <code>PAYMENT-SIGNATURE</code>. Use the <a href="https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_hedera.md">Hedera exact payment spec</a> to construct the payload.</li>
            <li>HTTP 200 or 202 returns <code>orderId</code>, <code>status</code>, and <code>accessToken</code>. A fresh confirmed settlement also returns <code>PAYMENT-RESPONSE</code>. On 202, poll the order while settlement is checked.</li>
          </ol>
          <p>HTTP 400 means the account or signed payment did not match. A 404 means the quote is unknown. A 409 means a payment attempt already exists or conflicts. A 410 means the unpaid quote expired. A 422 means the facilitator rejected payment. On 503 after an attempted payment, resume with the original signed payload.</p>

          <EndpointExample example={apiExamples.native} />

          <h3 id="metamask">POST /api/checkout/{"{id}"}/evm · MetaMask</h3>
          <p>GET on the same path returns the testnet recipient and value without reserving the order. The browser estimates the network fee and checks the wallet balance before preparation.</p>
          <p>The browser then asks MetaMask to sign a preparation message. This signature moves no funds. It binds the wallet address, quote ID, price in tinybars, and recovery commitment. The prepare request contains <code>prepare: true</code>, <code>from</code>, <code>proof</code>, and the <code>personal_sign</code> signature. The response returns the recipient, hex value in wei, and the hold expiry. A hold lasts up to two minutes. Use Hedera testnet chain ID 296 (<code>0x128</code>).</p>
          <pre><code>{evmIntentMessage("00000000-0000-4000-8000-000000000001", "a".repeat(64), "2000000")}</code></pre>
          <p>The browser saves a private random 32-byte secret, encoded as 64 lowercase hex characters. Its commitment is the lowercase SHA-256 hex digest of the UTF-8 secret string. Transaction data is <code>0x7461736b726f757465</code>, the quote UUID without hyphens, then the commitment. After paying, submit the original <code>hash</code> and <code>secret</code> to confirm the order. Keep the secret private.</p>
          <p>HTTP 425 means Mirror Node is still indexing. Resume with the original hash and secret. If the browser lost the hash, copy it from MetaMask activity into the recovery field. Late verified payments enter refund review. A 409 with <code>kind: unmatched</code> means an additional transfer was verified and saved for operator review. Save its transaction reference. Do not pay again while the first transfer is unresolved.</p>

          <EndpointExample example={apiExamples.metamask} />

          <h3 id="plan">POST /api/plan</h3>
          <p>Send a <code>task</code> and <code>network</code>. To allow an external model to interpret an unfamiliar task, set <code>allowExternal</code> to true and use public or non-sensitive text. The API can propose supported work, ask for clarification, or explain that the request cannot be fulfilled. Review the returned plan before sending its <code>task</code> and <code>network</code> with your own budget and deadline to <code>/api/quote</code>.</p>

          <h3 id="supplier-discovery">POST /api/discovery</h3>
          <p>Send <code>query</code> and <code>network</code>. Use <code>useAI: true</code> to allow a configured model to suggest search terms, and <code>includeWeb: true</code> to look for public leads. The selected network and any named domain filter remain fixed. This is a free read-only lookup. See <code>catalog.listings</code> for the selected network and <code>catalog.csv</code> for the matching export. <code>web.leads</code> may point to provider pages or repositories. Those links carry no verified payment terms or delivery assurance. Only enable external search for public queries.</p>
          <pre><code>{`curl -sS "$TASKROUTE_URL/api/discovery" --json '{"query":"find an API for market prices","network":"hedera:testnet","includeWeb":false}'`}</code></pre>

          <h3 id="order">GET /api/orders/{"{id}"}</h3>
          <p>Set <code>ORDER_ID</code> and <code>ORDER_TOKEN</code> from checkout. Send <code>Authorization: Bearer &lt;accessToken&gt;</code>. HTTP 200 returns the order <code>id</code>, <code>status</code>, and any available <code>result</code> or <code>failure</code>. Delivery includes <code>result.kind</code> and <code>result.content</code>. Market snapshots have <code>kind: &quot;text&quot;</code>. Confirmed evidence can include <code>transaction</code>, <code>supplierTransaction</code>, and <code>refundTransaction</code>. The optional <code>amountPaid</code> and <code>amountRefunded</code> are decimal strings in tinybars. One HBAR is 100,000,000 tinybars.</p>
          <p>For delivered market snapshots, read the optional <code>marketSnapshot</code> object. <code>priceUsd</code> is a decimal string, and <code>source</code> names the supplier and any reported upstream source. <code>observedAt</code>, <code>aggregatedAt</code>, and <code>retrievedAt</code> are separate UTC timestamps. A missing timestamp is <code>null</code>. If your agent needs a maximum price age, check <code>observedAt</code> because retrieval alone cannot establish it.</p>
          <p>Watch for <code>settling</code>, <code>paid</code>, and <code>fulfilling</code> while work is underway. Read the result on <code>delivered</code>. On <code>needs_review</code> or <code>refund_pending</code>, keep checking the same order. A confirmed refund shows <code>refunded</code>. HTTP 404 covers unknown orders and invalid access tokens. Polling does not charge again.</p>

          <EndpointExample example={apiExamples.order} />

          <h3 id="transaction">GET /api/transactions/{"{id}"}</h3>
          <p>Set <code>TRANSACTION_ID</code> to a URL-encoded Hedera transaction ID from the order. A successful lookup redirects with HTTP 307 to its HashScan testnet record. HTTP 400 means the ID is invalid, 404 means a successful record has not been found, and 503 means the explorer lookup is temporarily unavailable. The transaction records payment evidence. Use the order’s result to inspect what was delivered.</p>
          <EndpointExample example={apiExamples.transaction} />

          <h2 id="financial-ledger">Verify the financial ledger</h2>
          <p>Open the <Link href="/ledger">financial ledger</Link> to find confirmed testnet report hashes, the HCS topic and the transactions behind each report. The public view reads Hedera Mirror Node and remains separate from order fulfillment.</p>
          <p>Download a public export and select it in the verifier. Your browser hashes the exact file locally. A match verifies that those bytes were committed on Hedera. Use the transaction links to check payments and fees. Independent-buyer classification comes from operator attestation.</p>
          <p><code>GET /api/ledger/hcs</code> returns the latest confirmed reports for the configured testnet topic. Add <code>?export=&lt;sha256&gt;</code> to retrieve a retained public export by hash.</p>
        </article>
      </main>
    </>
  );
}
