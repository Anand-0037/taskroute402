import Link from "next/link";
import Markdown from "react-markdown";
import styles from "./docs.module.css";

const orderSteps = `
1. **Get a quote.** Describe the result you need. Leave the budget blank for a free estimate. To request a payable quote, add an order limit in test HBAR and choose a delivery deadline.
2. **Connect and pay once.** Choose a Hedera Testnet wallet and confirm the quoted amount. A price preview means payment is currently unavailable.
3. **Open your result.** Follow the order status through delivery, inspect the transfers on HashScan, and download your private receipt.
`;

const metaMask = `
Install the MetaMask browser extension, then select **Connect wallet → MetaMask**.

Use **Add or switch to Hedera Testnet** to select chain \`296\`. MetaMask shows the network fee separately. Checkout first asks for a preparation signature, then shows the HBAR transfer for you to approve.

[Hedera network setup guide](https://docs.tokenization-studio.hedera.com/ats/getting-started/quick-start/)
`;

const walletConnect = `
Select a **Hedera Testnet** account inside HashPack or Kabila, then choose **Connect wallet → HashPack or Kabila** in TaskRoute when that option is available.

- **On desktop**, scan the QR code with your phone, or select **Copy pairing code** and paste it into the wallet’s WalletConnect screen.
- **On mobile**, select **Open HashPack** or **Open Kabila** if the wallet is installed. You can also copy the pairing code. Return to the same TaskRoute tab after approving.
`;

const recovery = `
- **Balance is too low.** [Get test HBAR](https://portal.hedera.com/faucet) for the wallet address you connected.
- **The wallet approved, but checkout was interrupted.** Keep the original tab open. Select **Retry the same payment**, or reload that tab and select **Resume payment confirmation**. If prompted, paste the original transaction hash from MetaMask Activity.
- **You closed the tab.** If you enabled the **24-hour recovery** option before paying, reopen the same TaskRoute web address in the same browser profile on the same device within 24 hours. With default settings, automatic recovery is limited to the original tab.
- **Confirmation is still pending.** Keep the original transaction reference and wait for reconciliation. Sending another transfer can charge you twice.
- **You already have a receipt.** Choose **Open order receipt** in the request form and import the JSON file. Keep it private because it grants access to your order.
- **The wallet flags this site as unsafe.** Stop before connecting or signing.
`;

export function CheckoutGuide() {
  return (
    <section className={styles.checkout} aria-labelledby="browser-checkout">
      <div className={styles.checkoutIntro}>
        <div>
          <h2 id="browser-checkout">Wallet setup and checkout</h2>
          <p>Review the quote before connecting a wallet. Paid orders use Hedera Testnet and test HBAR.</p>
        </div>
        <div className={styles.actions}>
          <Link className="primary-button" href="/#request">Open request form <span aria-hidden="true">↗</span></Link>
          <a className="outline-button" href="https://portal.hedera.com/faucet">Get test HBAR</a>
        </div>
      </div>
      <div className={styles.steps}><Markdown skipHtml>{orderSteps}</Markdown></div>
      <div className={styles.wallets}>
        <section className={styles.wallet} aria-labelledby="setup-metamask">
          <h3 id="setup-metamask">MetaMask</h3>
          <Markdown skipHtml>{metaMask}</Markdown>
        </section>
        <section className={styles.wallet} aria-labelledby="setup-walletconnect">
          <h3 id="setup-walletconnect">HashPack or Kabila</h3>
          <Markdown skipHtml>{walletConnect}</Markdown>
        </section>
      </div>
      <details className={styles.disclosure} id="payment-help">
        <summary>Recover a payment</summary>
        <Markdown skipHtml>{recovery}</Markdown>
      </details>
      <p className={styles.note}>For market data, check the quote’s freshness note. Retrieval time shows when TaskRoute fetched the result. The market observation time may be unavailable.</p>
    </section>
  );
}

