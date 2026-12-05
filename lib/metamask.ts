"use client";

import { evmAddress, evmChain, evmHash, evmIntentMessage, evmPaymentData } from "./evm-checkout";
import { evmAttemptKey } from "./wallet-receipt";
import { endpointFor, tinybars, type FixedQuote } from "./wallet-payment";

type Provider = {
  isMetaMask?: boolean;
  providers?: Provider[];
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: () => void): void;
  removeListener?(event: string, listener: () => void): void;
};

let announced: Provider | undefined;

export function findMetaMask() {
  const injected = (window as Window & { ethereum?: Provider }).ethereum;
  if (!announced) {
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<{ info?: { rdns?: string }; provider?: Provider }>).detail;
      if (detail?.info?.rdns === "io.metamask" && detail.provider) announced = detail.provider;
    };
    window.addEventListener("eip6963:announceProvider", receive);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    window.removeEventListener("eip6963:announceProvider", receive);
  }
  if (announced) return announced;
  if (injected?.providers) return injected.providers.find((provider) => provider.isMetaMask);
  return injected?.isMetaMask ? injected : undefined;
}

export async function switchToTestnet(provider: Provider) {
  if (await provider.request({ method: "eth_chainId" }) === evmChain) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: evmChain }] });
  } catch (error) {
    if ((error as { code?: number }).code !== 4902) throw error;
    await provider.request({ method: "wallet_addEthereumChain", params: [{
      chainId: evmChain, chainName: "Hedera Testnet",
      nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
      rpcUrls: ["https://testnet.hashio.io/api"], blockExplorerUrls: ["https://hashscan.io/testnet"],
    }] });
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: evmChain }] });
  }
  if (await provider.request({ method: "eth_chainId" }) !== evmChain) throw Error("Switch MetaMask to Hedera Testnet.");
}


export async function payWithMetaMask(quote: FixedQuote, account: string) {
  const provider = findMetaMask();
  if (!provider) throw Error("Open this site in a browser with MetaMask.");
  await switchToTestnet(provider);
  const accounts = await provider.request({ method: "eth_accounts" }) as string[];
  if (accounts[0]?.toLowerCase() !== account) throw Error("Reconnect your MetaMask account.");

  const path = endpointFor(quote).pathname + "/evm";
  const amount = tinybars(quote.amount);
  const value = "0x" + (amount * 10_000_000_000n).toString(16);
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const proof = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const message = evmIntentMessage(quote.id, proof, amount.toString());
  const encodedMessage = "0x" + Array.from(new TextEncoder().encode(message), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signature = await provider.request({ method: "personal_sign", params: [encodedMessage, account] });
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prepare: true, from: account, proof, signature }),
    redirect: "error", signal: AbortSignal.timeout(15000),
  });
  const payment = await response.json();
  const expiresAt = Date.parse(payment.expiresAt);
  if (!response.ok) throw Error(payment.message ?? "Could not prepare the payment.");
  if (!evmAddress.test(payment.to) || payment.value !== value || !Number.isFinite(expiresAt)) {
    throw Error("Payment terms do not match the quote.");
  }
  if (await provider.request({ method: "eth_chainId" }) !== evmChain) throw Error("Switch MetaMask to Hedera Testnet.");
  if (expiresAt <= Date.now() + 5000) throw Error("The checkout hold is too close to expiry. Request a new quote.");
  const pending = { path, body: JSON.stringify({ secret }), header: "" };
  // Save the recovery commitment before MetaMask can broadcast, including if its response is lost.
  sessionStorage.setItem(evmAttemptKey, JSON.stringify(pending));
  let hash: unknown;
  try {
    hash = await provider.request({ method: "eth_sendTransaction", params: [
      { from: account, to: payment.to, value, data: evmPaymentData(quote.id, proof), chainId: evmChain },
    ] });
  } catch (error) {
    if ((error as { code?: number })?.code === 4001) sessionStorage.removeItem(evmAttemptKey);
    throw error;
  }
  if (typeof hash !== "string" || !evmHash.test(hash)) throw Error("MetaMask did not return a payment reference. Check wallet activity.");
  const attempt = { ...pending, body: JSON.stringify({ hash, secret }) };
  try { sessionStorage.setItem(evmAttemptKey, JSON.stringify(attempt)); } catch { /* The earlier recovery record is still available. */ }
  return attempt;
}
