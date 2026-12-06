"use client";

import { createContext, useContext, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { RequestForm } from "./request-form";
import { WalletButton } from "./wallet-button";

type Status =
  | { kind: "checked"; checkedAt: number; ready: boolean; rhizo: boolean; conditional: boolean; composed: boolean; mixed: boolean; scoutbook: boolean; blocker: string | null }
  | { kind: "failed" };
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
    let inFlight = false;
    async function read() {
      if (document.hidden || inFlight || Date.now() - checked < 15_000) return;
      checked = Date.now();
      inFlight = true;
      try {
        const response = await fetch("/api/readiness", { cache: "no-store",
          signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(15_000)]) });
        if (!response.ok) throw Error("Readiness unavailable");
        const data = await response.json();
        if (typeof data.checkoutAvailable?.testnet !== "boolean") throw Error("Invalid checkout status");
        if (!cancel.signal.aborted) setStatus({
          kind: "checked", checkedAt: Date.now(), ready: data.checkoutAvailable.testnet,
          rhizo: data.rhizoCheckoutAvailable?.testnet === true,
          conditional: data.conditionalCheckoutAvailable?.testnet === true,
          composed: data.composedCheckoutAvailable?.testnet === true,
          mixed: data.mixedCheckoutAvailable?.testnet === true,
          scoutbook: data.scoutbookCheckoutAvailable?.testnet === true,
          blocker: typeof data.testnetCheckoutBlocker === "string" ? data.testnetCheckoutBlocker : null,
        });
      } catch {
        if (!cancel.signal.aborted) setStatus({ kind: "failed" });
      } finally {
        inFlight = false;
      }
    }
    void read();
    const timer = window.setInterval(read, 30_000);
    document.addEventListener("visibilitychange", read);
    window.addEventListener("online", read);
    return () => {
      cancel.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("online", read);
    };
  }, [revision]);
  return <Checkout.Provider value={{ status, refresh }}>{children}</Checkout.Provider>;
}

export function HomeWallet() {
  const status = useContext(Checkout)?.status ?? null;
  return <WalletButton checkoutReady={status?.kind === "checked" && status.ready} checkoutChecking={status === null} />;
}

export function HomeRequest(props: Pick<ComponentProps<typeof RequestForm>,
  "initialTask" | "initialNetwork" | "heroCopy" | "marketBriefEnabled">) {
  const context = useContext(Checkout);
  const status = context?.status;
  const checked = status?.kind === "checked" ? status : undefined;
  return <RequestForm {...props} snapshotReady={checked?.ready === true} rhizoReady={checked?.rhizo === true}
    conditionalReady={checked?.conditional === true} composedReady={checked?.composed === true} mixedReady={checked?.mixed === true} scoutbookReady={checked?.scoutbook === true}
    checkoutChecking={!status} checkoutCheckFailed={status?.kind === "failed"} checkoutCheckedAt={checked?.checkedAt}
    refreshCheckout={context?.refresh} checkoutBlocker={checked?.blocker} />;
}

export function PaidAvailability({ requiresRhizo, conditional = false, scoutbook = false }: {
  requiresRhizo: boolean; conditional?: boolean; scoutbook?: boolean;
}) {
  const status = useContext(Checkout)?.status ?? null;
  const ready = status?.kind === "checked" &&
    (conditional ? status.conditional : scoutbook ? status.scoutbook : requiresRhizo ? status.rhizo : status.ready);
  return <span className="format">{conditional && status?.kind === "checked" ? "Live supplier check · Hedera testnet"
    : ready ? "Paid · Hedera testnet"
    : status?.kind === "checked" ? "Preview · Hedera testnet" : "Hedera testnet"}</span>;
}
