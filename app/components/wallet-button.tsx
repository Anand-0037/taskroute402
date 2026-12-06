"use client";

import { useEffect, useRef, useState } from "react";
import { findMetaMask, switchToTestnet } from "@/lib/metamask";
import { isMobileWalletBrowser, walletPairingLinks } from "@/lib/wallet-links";
import { backToWallets, closeWallet, connectMetaMask, connectWalletConnect, disconnectWallet, openWallet, useWallet, walletConnectAvailable } from "@/lib/wallet-session";

function PairingActions({ pairing }: { pairing: { uri: string; qr: string } }) {
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const mobile = isMobileWalletBrowser(navigator);
  const links = walletPairingLinks(pairing.uri);

  return <>
    <div className="wallet-qr-frame">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="pairing-code" src={pairing.qr} alt="WalletConnect pairing QR code" width="240" height="240" />
    </div>
    <div className="wallet-pairing-actions">
      {mobile && links && <>
        <a className="outline-button" href={links.hashpack}>Open HashPack</a>
        <a className="outline-button" href={links.kabila}>Open Kabila</a>
      </>}
      <button className="outline-button" type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(pairing.uri);
          setCopy("copied");
        } catch {
          setCopy("manual");
        }
      }}>Copy pairing code</button>
    </div>
    <p>In HashPack or Kabila, open WalletConnect and paste the code, or scan the QR with your phone. Select a Hedera testnet account.</p>
    {copy === "copied" && <p role="status">Pairing code copied.</p>}
    {copy === "manual" && <div>
      <p role="status">Select the code below and copy it manually.</p>
      <input className="wallet-pairing-code" aria-label="WalletConnect pairing code" readOnly value={pairing.uri}
        onFocus={(event) => event.currentTarget.select()} />
    </div>}
    <button className="text-link wallet-back" type="button" onClick={backToWallets}>Back to wallets</button>
  </>;
}

export function WalletButton({ checkoutReady, checkoutChecking = false }: { checkoutReady: boolean; checkoutChecking?: boolean }) {
  const [setupMessage, setSetupMessage] = useState("");
  const [switching, setSwitching] = useState(false);

  async function setupMetaMask() {
    const provider = findMetaMask();
    if (!provider) {
      setSetupMessage("Open TaskRoute in a browser with the MetaMask extension.");
      return;
    }
    setSwitching(true);
    setSetupMessage("Check MetaMask for the Hedera Testnet network request.");
    try {
      await switchToTestnet(provider);
      setSetupMessage("Hedera Testnet selected. You can now connect your test wallet.");
    } catch {
      setSetupMessage("Switch to Hedera Testnet in MetaMask or review the network setup guide.");
    } finally {
      setSwitching(false);
    }
  }

  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const metaMaskButton = useRef<HTMLButtonElement>(null);
  const pairingButton = useRef<HTMLButtonElement>(null);
  const chosenWallet = useRef<"metamask" | "walletconnect" | null>(null);
  const { accountId, connecting, message, open, pairing } = useWallet();
  const phase = pairing ? "pairing" : connecting ? "connecting" : "choices";

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);

  useEffect(() => {
    if (!open) {
      chosenWallet.current = null;
      return;
    }
    if (phase !== "choices") {
      title.current?.focus();
    } else if (chosenWallet.current) {
      const choice = chosenWallet.current === "metamask" ? metaMaskButton : pairingButton;
      choice.current?.focus();
      chosenWallet.current = null;
    }
  }, [open, phase]);

  return (
    <>
      <button className="wallet-button" type="button" onClick={openWallet} aria-haspopup="dialog"
        aria-label={accountId ? "Wallet connected" : "Connect wallet"}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" width="18" height="18" aria-hidden="true">
          <path d="M20 8V6a2 2 0 0 0-2-2H6a3 3 0 0 0 0 6h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3V7" />
          <path d="M22 13h-6a2 2 0 0 0 0 4h6M17 15h1" />
        </svg>
        <span className="wallet-button-copy">
          <span>{accountId ? "Wallet connected" : "Connect wallet"}</span>
          {accountId && <small>{accountId.startsWith("0x") ? accountId.slice(0, 6) + "…" + accountId.slice(-4) : accountId}</small>}
        </span>
      </button>
      <dialog ref={dialog} className="wallet-dialog" aria-labelledby="wallet-title" onClose={closeWallet}>
        <form method="dialog"><button className="dialog-close" aria-label="Close wallet dialog">×</button></form>
        <span className="chain"><span aria-hidden="true">H</span> Hedera testnet</span>
        <h2 ref={title} tabIndex={-1} id="wallet-title">{pairing ? "Pair HashPack or Kabila" : accountId ? "Connected wallet" : "Connect wallet"}</h2>
        <p>TaskRoute orders use test HBAR. {accountId ? "This wallet is connected to Hedera testnet." : "Choose a wallet with a Hedera testnet account."}</p>
        {checkoutChecking && <p role="status">Checking payment availability…</p>}
        {!checkoutChecking && !checkoutReady && <p className="checkout-notice"><strong>Checkout unavailable</strong> · Price previews and free lookups are available.</p>}
        {accountId && <p>{accountId}</p>}
        {message && <div className="wallet-status" role="status">{message}</div>}
        {pairing && <PairingActions key={pairing.uri} pairing={pairing} />}
        {accountId && <button className="outline-button wallet-action" type="button" onClick={disconnectWallet}>Disconnect wallet</button>}
        {!accountId && !connecting && !pairing && <div className="wallet-options">
          {walletConnectAvailable && <button ref={pairingButton} className="outline-button wallet-action" type="button" disabled={switching}
            onClick={() => {
              chosenWallet.current = "walletconnect";
              void connectWalletConnect();
            }}>HashPack or Kabila</button>}
          {walletConnectAvailable && <p className="form-hint">HashPack and Kabila use sponsored checkout. MetaMask adds a network fee.</p>}
          <button ref={metaMaskButton} className="outline-button wallet-action" type="button" disabled={switching} onClick={() => {
            chosenWallet.current = "metamask";
            void connectMetaMask();
          }}>MetaMask</button>
          <button className="text-link" type="button" disabled={switching} onClick={setupMetaMask}>Add or switch to Hedera Testnet</button>
        </div>}
        {setupMessage && <p role="status">{setupMessage}</p>}
        <div className="wallet-help">
          <a href="https://portal.hedera.com/faucet" target="_blank" rel="noopener noreferrer">Get test HBAR</a>
          <a href="/docs#browser-checkout">Wallet setup guide</a>
        </div>
      </dialog>
    </>
  );
}
