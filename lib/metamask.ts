"use client";

import { evmAddress, evmChain, evmHash, evmIntentMessage, evmPaymentData } from "./evm-checkout";
import { evmAttemptKey, type PaymentAttempt } from "./wallet-receipt";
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


function rpcQuantity(value: unknown) {
  if (typeof value !== "string" || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw Error("Invalid Hedera fee or balance response.");
  return BigInt(value);
}

export async function ensureMetaMaskPaymentBalance(
  provider: Pick<Provider, "request">,
  transaction: { from: string; to: string; value: string; data: string },
) {
  const [balanceResult, gasPriceResult] = await Promise.all([
    provider.request({ method: "eth_getBalance", params: [transaction.from, "latest"] }),
    provider.request({ method: "eth_gasPrice" }),
  ]);
  const balance = rpcQuantity(balanceResult);
  const value = rpcQuantity(transaction.value);
  const gasPrice = rpcQuantity(gasPriceResult);
  if (gasPrice === 0n) throw Error("Hedera returned an invalid fee estimate. No payment was requested.");
  const requireBalance = (minimum: bigint) => {
    if (balance >= minimum) return;
    const roundedTinybars = (minimum + 9_999_999_999n) / 10_000_000_000n;
    const hbar = (roundedTinybars / 100_000_000n).toString() + "." +
      (roundedTinybars % 100_000_000n).toString().padStart(8, "0");
    throw Error("This payment and its estimated network fee need at least " + hbar + " test HBAR in MetaMask.");
  };
  // The minimum intrinsic cost is known even when the RPC refuses to estimate an underfunded transfer.
  requireBalance(value + 21_000n * gasPrice);
  let gasLimit: bigint;
  try {
    gasLimit = rpcQuantity(await provider.request({ method: "eth_estimateGas", params: [transaction] }));
    if (gasLimit < 21_000n) throw Error("Invalid gas estimate.");
  } catch {
    throw Error("MetaMask could not estimate the Hedera network fee. Check your test HBAR balance and try again.");
  }
  const fee = gasLimit * gasPrice;
  requireBalance(value + fee);
  return { fee: formatWalletHbar(fee), total: formatWalletHbar(value + fee) };
}

function formatWalletHbar(weibar: bigint) {
  const rounded = (weibar + 9_999_999_999n) / 10_000_000_000n;
  return ((rounded / 100_000_000n) + "." + (rounded % 100_000_000n).toString().padStart(8, "0")).replace(/0+$/, "").replace(/\\.$/, "");
}

async function transferTerms(quote: FixedQuote, account: string, proof: string) {
  const path = endpointFor(quote).pathname + "/evm";
  const amount = tinybars(quote.amount);
  const value = "0x" + (amount * 10_000_000_000n).toString(16);
  const response = await fetch(path, { redirect: "error", signal: AbortSignal.timeout(15000) });
  const terms = await response.json();
  if (!response.ok) throw Error(terms.message ?? "Could not check the payment terms.");
  if (!evmAddress.test(terms.to) || terms.value !== value) throw Error("Payment terms do not match the quote.");
  return { path, amount, value, transaction: { from: account, to: terms.to as string, value, data: evmPaymentData(quote.id, proof) } };
}

export async function estimateMetaMaskTotal(quote: FixedQuote, account: string) {
  const provider = findMetaMask();
  if (!provider || await provider.request({ method: "eth_chainId" }) !== evmChain) throw Error("Select Hedera testnet to estimate the fee.");
  // A nonzero commitment models the same calldata size before the real secret is generated.
  const { transaction } = await transferTerms(quote, account, "ff".repeat(32));
  return ensureMetaMaskPaymentBalance(provider, transaction);
}

export class MetaMaskPaymentDeclined extends Error {}

export async function payWithMetaMask(quote: FixedQuote, account: string, persist?: (attempt: PaymentAttempt | null) => void) {
  const provider = findMetaMask();
  if (!provider) throw Error("Open this site in a browser with MetaMask.");
  await switchToTestnet(provider);
  const accounts = await provider.request({ method: "eth_accounts" }) as string[];
  if (accounts[0]?.toLowerCase() !== account) throw Error("Reconnect your MetaMask account.");

  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const proof = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const { path, amount, value, transaction } = await transferTerms(quote, account, proof);
  await ensureMetaMaskPaymentBalance(provider, transaction);
  if (await provider.request({ method: "eth_chainId" }) !== evmChain) throw Error("Switch MetaMask to Hedera Testnet.");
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
  if (!evmAddress.test(payment.to) || payment.to.toLowerCase() !== transaction.to.toLowerCase() ||
      payment.value !== value || !Number.isFinite(expiresAt)) {
    throw Error("Payment terms do not match the quote.");
  }
  if (await provider.request({ method: "eth_chainId" }) !== evmChain) throw Error("Switch MetaMask to Hedera Testnet.");
  if (expiresAt <= Date.now() + 5000) throw Error("The checkout hold is too close to expiry. Request a new quote.");
  const pending = { path, body: JSON.stringify({ secret }), header: "", conditionalPolicy: quote.conditionalPolicy };
  // Save the recovery commitment before MetaMask can broadcast, including if its response is lost.
  persist?.(pending);
  try { sessionStorage.setItem(evmAttemptKey, JSON.stringify(pending)); } catch {
    if (!persist) throw Error("This browser could not save the payment reference. Allow browser storage before paying.");
  }
  let hash: unknown;
  try {
    hash = await provider.request({ method: "eth_sendTransaction", params: [
      { ...transaction, chainId: evmChain },
    ] });
  } catch (error) {
    if ((error as { code?: number })?.code === 4001) {
      try { sessionStorage.removeItem(evmAttemptKey); } catch { /* This tab may have disabled storage. */ }
      try { persist?.(null); } catch { /* A disabled storage backend cannot change the wallet's rejection. */ }
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      throw new MetaMaskPaymentDeclined("You declined the MetaMask payment." + (remaining
        ? " The checkout reservation expires in about " + remaining + " seconds. If a fresh checkout is blocked, try again after it expires."
        : ""));
    }
    throw error;
  }
  if (typeof hash !== "string" || !evmHash.test(hash)) throw Error("MetaMask did not return a payment reference. Check wallet activity.");
  const attempt = { ...pending, body: JSON.stringify({ hash, secret }) };
  try { sessionStorage.setItem(evmAttemptKey, JSON.stringify(attempt)); } catch { /* The earlier recovery record is still available. */ }
  try { persist?.(attempt); } catch { /* The pre-broadcast commitment is already saved. */ }
  return attempt;
}
