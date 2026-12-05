import Link from "next/link";

export default function DocsPage() {
  return (
    <main className="section shell">
      <Link className="text-link" href="/">← Back to TaskRoute</Link>
      <h1>Order on Hedera testnet</h1>
      <p>Check the work and price before you connect a wallet. TaskRoute currently delivers a USD market snapshot for one of HBAR, BTC, ETH, SOL, or USDC.</p>
      <h2>Pay and retrieve your result</h2>
      <ol>
        <li>Describe the task, deadline, and maximum price. Review the fixed quote and when it expires.</li>
        <li>Choose HashPack or Kabila through WalletConnect, or use the MetaMask browser extension. On desktop, scan the pairing QR or paste the pairing code into WalletConnect in your Hedera wallet. On mobile, choose the installed wallet by name. All payments use test HBAR. MetaMask shows its network fees separately.</li>
        <li>Open the order to see the result and HashScan links. Download the private order receipt to reopen it later. Keep the file private because it grants access to your order.</li>
      </ol>
      <h2>If payment is still being checked</h2>
      <p>Resume the original payment from the same browser tab. TaskRoute checks the previous approval or transaction. Failed delivery enters refund review and the order shows the refund once Hedera confirms it.</p>
      <h2>Call from an agent</h2>
      <p>Read <a href="/api/capabilities">the capability API</a>. Send a JSON POST to <code>/api/quote</code> with <code>task</code>, <code>deadline</code> (hour, today, or tomorrow), and <code>maxPrice</code> as a decimal HBAR string.</p>
      <p>POST the numeric Hedera <code>accountId</code> to the returned <code>checkoutPath</code>. Read the native Hedera x402 v2 payment challenge. Bind the transfer memo to <code>taskroute:&lt;quote ID&gt;</code> and send the signed response in <code>PAYMENT-SIGNATURE</code>. Use the same original signature if confirmation is interrupted.</p>
      <p>Poll <code>GET /api/orders/&lt;order ID&gt;</code> with <code>Authorization: Bearer &lt;accessToken&gt;</code> to read the order, status, and result. Polling does not charge again.</p>
    </main>
  );
}
