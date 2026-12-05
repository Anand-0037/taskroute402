"use client";

import { useEffect, useRef, useState } from "react";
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

export function WalletButton() {
  const dialog = useRef<HTMLDialogElement>(null);
  const { accountId, connecting, message, open, pairing } = useWallet();

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) element.showModal();
    if (!open && element.open) element.close();
  }, [open]);

  return (
    <>
      <button className="wallet-button" type="button" onClick={openWallet} aria-haspopup="dialog">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" width="18" height="18" aria-hidden="true">
          <path d="M20 8V6a2 2 0 0 0-2-2H6a3 3 0 0 0 0 6h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H6a3 3 0 0 1-3-3V7" />
          <path d="M22 13h-6a2 2 0 0 0 0 4h6M17 15h1" />
        </svg>
        <span>{accountId ? (accountId.startsWith("0x") ? accountId.slice(0, 6) + "…" + accountId.slice(-4) : accountId) : "Connect wallet"}</span>
      </button>
      <dialog ref={dialog} className="wallet-dialog" aria-labelledby="wallet-title" onClose={closeWallet}>
        <form method="dialog"><button className="dialog-close" aria-label="Close wallet dialog">×</button></form>
        <span className="chain"><span aria-hidden="true">H</span> Hedera testnet</span>
        <h2 id="wallet-title">{accountId ? "Connected wallet" : "Connect wallet"}</h2>
        {accountId && <p>{accountId}</p>}
        {message && <div className="wallet-status" role="status">{message}</div>}
        {pairing && <PairingActions key={pairing.uri} pairing={pairing} />}
        {accountId && <button className="outline-button wallet-action" type="button" onClick={disconnectWallet}>Disconnect wallet</button>}
        {!accountId && !connecting && <button className="outline-button wallet-action" type="button" onClick={connectMetaMask}>MetaMask</button>}
        {walletConnectAvailable && !accountId && !connecting && <button className="outline-button wallet-action" type="button" onClick={connectWalletConnect}>HashPack or Kabila</button>}
        {walletConnectAvailable && !accountId && !connecting && <div className="wallet-picker-links">
          <p>Get a Hedera wallet</p>
          <a href="https://www.hashpack.app/" target="_blank" rel="noopener noreferrer">HashPack <span aria-hidden="true">↗</span></a>
          <a href="https://kabila.app/docs/kabila-wallet" target="_blank" rel="noopener noreferrer">Kabila Wallet <span aria-hidden="true">↗</span></a>
        </div>}
      </dialog>
    </>
  );
}
