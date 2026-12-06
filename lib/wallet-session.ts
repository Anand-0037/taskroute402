"use client";

import { useSyncExternalStore } from "react";
import { evmAddress } from "./evm-checkout";
import { findMetaMask, switchToTestnet } from "./metamask";
import type SignClient from "@walletconnect/sign-client";

export const testnet = "hedera:testnet";
const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID?.trim();
export const walletConnectAvailable = Boolean(projectId);
const signMethod = "hedera_signTransaction";
const prefix = testnet + ":";
const initial = {
  accountId: null as string | null,
  mode: null as "native" | "metamask" | null,
  open: false,
  connecting: false,
  pairing: null as { uri: string; qr: string } | null,
  message: "",
};

let snapshot = initial;
let clientPromise: Promise<SignClient> | undefined;
let activeTopic: string | null = null;
let pendingPairing: { dismissed: boolean } | null = null;
let dismissedPairings = 0;
const dismissedWalletTopics = new Set<string>();
let stopMetaMask: (() => void) | undefined;
const listeners = new Set<() => void>();

function update(state: Partial<typeof initial>) {
  snapshot = { ...snapshot, ...state };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useWallet() {
  return useSyncExternalStore(subscribe, () => snapshot, () => initial);
}

function readAccount(accounts: string[]) {
  return accounts
    .filter((candidate) => candidate.startsWith(prefix))
    .map((candidate) => candidate.slice(prefix.length))
    .find((candidate) => /^0\.0\.\d+$/.test(candidate));
}

function activate(topic: string, namespace?: { accounts: string[]; methods: string[] }) {
  if (!namespace?.methods.includes(signMethod)) return false;
  const accountId = readAccount(namespace.accounts);
  if (!accountId) return false;

  activeTopic = topic;
  update({ accountId, mode: "native", open: false, pairing: null, message: "" });
  return true;
}

function clearActive(topic: string) {
  if (topic !== activeTopic) return;
  activeTopic = null;
  update({ accountId: null, mode: null, pairing: null });
}

function loadClient() {
  if (!projectId) throw new Error("WalletConnect project ID is missing.");
  if (clientPromise) return clientPromise;

  clientPromise = import("@walletconnect/sign-client").then(async ({ default: Client }) => {
    const client = await Client.init({
      projectId,
      logger: "error",
      metadata: {
        name: "TaskRoute 402",
        description: "Hedera testnet checkout",
        url: window.location.origin,
        icons: [window.location.origin + "/taskroute-mark.png"],
      },
    });
    client.on("session_delete", ({ topic }) => clearActive(topic));
    client.on("session_expire", ({ topic }) => clearActive(topic));
    client.on("session_update", ({ topic, params }) => {
      if (topic !== activeTopic) return;
      const wasOpen = snapshot.open;
      if (activate(topic, params.namespaces.hedera)) update({ open: wasOpen });
      else clearActive(topic);
    });
    return client;
  }).catch((error) => {
    clientPromise = undefined;
    throw error;
  });
  return clientPromise;
}

export function openWallet() {
  update({ open: true, message: "" });
}

export async function connectMetaMask() {
  if (snapshot.accountId || snapshot.connecting) return;
  const provider = findMetaMask();
  if (!provider) {
    update({ message: "Open this site in a browser with the MetaMask extension." });
    return;
  }
  update({ connecting: true, message: "Approve the connection in MetaMask…" });
  try {
    const accounts = await provider.request({ method: "eth_requestAccounts" }) as string[];
    if (typeof accounts[0] !== "string" || !evmAddress.test(accounts[0])) throw Error("Choose an account in MetaMask.");
    await switchToTestnet(provider);
    update({ accountId: accounts[0].toLowerCase(), mode: "metamask", open: false, message: "" });
    const clear = () => {
      stopMetaMask?.();
      update({ accountId: null, mode: null, message: "Reconnect MetaMask to continue." });
    };
    stopMetaMask = () => {
      provider.removeListener?.("accountsChanged", clear);
      provider.removeListener?.("chainChanged", clear);
      stopMetaMask = undefined;
    };
    provider.on?.("accountsChanged", clear);
    provider.on?.("chainChanged", clear);
  } catch (error) {
    update({ message: error instanceof Error ? error.message : "MetaMask could not connect." });
  } finally {
    update({ connecting: false });
  }
}

export async function connectWalletConnect() {
  if (snapshot.accountId || snapshot.connecting) return;
  if (!projectId) {
    update({ message: "WalletConnect is unavailable on this site right now." });
    return;
  }

  const attempt = { dismissed: false };
  pendingPairing = attempt;
  update({ connecting: true, message: "Preparing WalletConnect…" });
  try {
    const client = await loadClient();
    if (pendingPairing !== attempt) return;
    // A dismissed approval can briefly exist in the SDK session store before we disconnect it.
    if (!dismissedPairings) {
      for (const session of client.session.getAll()) {
        if (!dismissedWalletTopics.has(session.topic) && session.expiry > Date.now() / 1000 &&
            activate(session.topic, session.namespaces.hedera)) return;
      }
    }

    const { uri, approval } = await client.connect({
      requiredNamespaces: {
        hedera: { chains: [testnet], methods: [signMethod], events: [] },
      },
    });
    const approved = approval().catch(() => null);
    if (uri && pendingPairing === attempt) {
      try {
        const { default: QRCode } = await import("qrcode");
        const qr = await QRCode.toDataURL(uri, { width: 240, margin: 2 });
        if (pendingPairing === attempt) update({ pairing: { uri, qr }, message: "" });
      } catch {
        if (pendingPairing === attempt) update({ message: "Could not display the pairing code. Close WalletConnect and retry." });
      }
    } else if (pendingPairing === attempt) {
      update({ message: "Approve the connection in your wallet." });
    }
    const session = await approved;
    if (!session) throw Error("WalletConnect approval failed.");
    if (pendingPairing !== attempt) {
      if (session.topic !== activeTopic) {
        dismissedWalletTopics.add(session.topic);
        await client.disconnect({ topic: session.topic, reason: { code: 6000, message: "Pairing cancelled" } }).catch(() => {});
      }
      return;
    }
    if (!activate(session.topic, session.namespaces.hedera)) {
      await client.disconnect({ topic: session.topic, reason: { code: 6000, message: "Testnet signing required" } }).catch(() => {});
      if (pendingPairing === attempt) {
        update({ message: "The wallet did not authorize Hedera testnet transaction signing. Select a compatible testnet account and try again." });
      }
    }
  } catch {
    if (pendingPairing === attempt) update({ message: "WalletConnect did not finish pairing. Try again with your wallet open." });
  } finally {
    if (attempt.dismissed) dismissedPairings--;
    if (pendingPairing === attempt) {
      pendingPairing = null;
      update({ connecting: false, pairing: null });
    }
  }
}

function dismissWalletConnect() {
  if (!pendingPairing) return false;
  pendingPairing.dismissed = true;
  pendingPairing = null;
  dismissedPairings++;
  return true;
}

export function backToWallets() {
  if (dismissWalletConnect()) update({ connecting: false, pairing: null, message: "" });
}

export function closeWallet() {
  const dismissed = dismissWalletConnect();
  update(dismissed ? { open: false, connecting: false, pairing: null, message: "" } : { open: false });
}

export async function disconnectWallet() {
  if (snapshot.mode === "metamask") {
    stopMetaMask?.();
    update({ accountId: null, mode: null, open: false, message: "" });
    return;
  }
  if (!activeTopic || !clientPromise) return;
  const topic = activeTopic;
  try {
    const client = await clientPromise;
    await client.disconnect({ topic, reason: { code: 6000, message: "User disconnected" } });
    clearActive(topic);
    update({ open: false, message: "" });
  } catch {
    update({ message: "Could not disconnect here. End the session from your wallet." });
  }
}

export async function requestTestnetSignature(accountId: string, transactionBody: string) {
  const topic = activeTopic;
  if (!topic || !clientPromise || snapshot.accountId !== accountId) throw new Error("Connect your Hedera testnet wallet.");
  const client = await clientPromise;
  const namespace = client.session.get(topic).namespaces.hedera;
  if (!namespace?.methods.includes(signMethod) || !namespace.accounts.includes(prefix + accountId)) {
    clearActive(topic);
    throw new Error("Reconnect your Hedera testnet wallet.");
  }

  const response = await client.request<{ signatureMap?: string }>({
    topic,
    chainId: testnet,
    request: {
      method: signMethod,
      params: { signerAccountId: prefix + accountId, transactionBody },
    },
  });
  if (!response?.signatureMap || typeof response.signatureMap !== "string") {
    throw new Error("The wallet returned no transaction signature.");
  }
  return response.signatureMap;
}
