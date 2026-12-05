"use client";

import { createContext, useContext, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { RequestForm } from "./request-form";
import { WalletButton } from "./wallet-button";

type Status = { ready: boolean; rhizo: boolean; reserve: boolean; facilitator: boolean };
const paused: Status = { ready: false, rhizo: false, reserve: false, facilitator: false };
const Checkout = createContext<{ status: Status | null; refresh: () => void } | null>(null);

export function HomeCheckout({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [revision, setRevision] = useState(0);
  function refresh() {
    setStatus(null);
    setRevision(value => value + 1);
  }
  useEffect(() => {
    const cancel = new AbortController();
    let checked = 0;
    async function read() {
      if (document.hidden || Date.now() - checked < 15_000) return;
      checked = Date.now();
      try {
        const response = await fetch("/api/readiness", { cache: "no-store",
          signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(15_000)]) });
        if (!response.ok) throw Error("Readiness unavailable");
        const data = await response.json();
        if (!cancel.signal.aborted) setStatus({
          ready: data.checkoutAvailable?.testnet === true, rhizo: data.rhizoCheckoutAvailable?.testnet === true,
          reserve: ["reserve", "reserve_unverified"].includes(data.testnetCheckoutBlocker),
          facilitator: data.testnetCheckoutBlocker === "facilitator",
        });
      } catch {
        if (!cancel.signal.aborted) setStatus(paused);
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => { cancel.abort(); document.removeEventListener("visibilitychange", read); };
  }, [revision]);
  return <Checkout.Provider value={{ status, refresh }}>{children}</Checkout.Provider>;
}

export function HomeWallet() {
  const status = useContext(Checkout)?.status ?? null;
  return <WalletButton checkoutReady={status?.ready === true} checkoutChecking={status === null} />;
}

export function HomeRequest(props: Pick<ComponentProps<typeof RequestForm>,
  "initialTask" | "initialNetwork" | "heroCopy">) {
  const context = useContext(Checkout);
  const status = context?.status;
  return <RequestForm {...props} snapshotReady={status?.ready === true} rhizoReady={status?.rhizo === true}
    checkoutChecking={!status} refreshCheckout={context?.refresh} reservePaused={status?.reserve === true}
    facilitatorPaused={status?.facilitator === true} />;
}

export function PaidAvailability({ requiresRhizo }: { requiresRhizo: boolean }) {
  const status = useContext(Checkout)?.status ?? null;
  const ready = requiresRhizo ? status?.rhizo : status?.ready;
  return <span className="format">{status === null ? "Testnet · Paid service" :
    ready ? "Paid · Hedera testnet" : "Preview · Hedera testnet"}</span>;
}
