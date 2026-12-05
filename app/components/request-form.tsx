"use client";

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { OrderReceipt, type OrderStatus } from "./order-receipt";
import { openWallet, useWallet } from "@/lib/wallet-session";
import { payWithMetaMask } from "@/lib/metamask";
import { signCheckout, type FixedQuote } from "@/lib/wallet-payment";
import { evmAttemptKey, maxReceiptBytes, orderAccess, orderAccessKey, parseOrderReceipt, pendingNativeKey, restoreCheckout, type OrderAccess } from "@/lib/wallet-receipt";

import { isCapabilityNetwork, paymentNetwork, type CapabilityNetwork } from "@/lib/capabilities";

type Result = {
  network?: CapabilityNetwork;
  usdPerHbar?: string;
  expiresAt?: string;
  source?: string;
  supplier?: string;
  supplierPrice?: string;
  buyerCap?: string;
  kind: "matched" | "unavailable" | "invalid" | "budget" | "catalog" | "exchange-rate";
  csv?: string;
  message: string;
  capability?: string;
  format?: string;
  supplierMinimum?: string;
  quote?: FixedQuote;
};

function readableTime(value: string) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" }).format(new Date(value));
}

function fetchOrder(handle: OrderAccess, signal: AbortSignal) {
  return fetch("/api/orders/" + encodeURIComponent(handle.orderId), {
    cache: "no-store",
    headers: { Authorization: "Bearer " + handle.accessToken },
    redirect: "error",
    signal,
  });
}

type OpenedReceipt = { access: OrderAccess; order: OrderStatus };

export function RequestForm({ heroCopy, checkoutReady, initialTask }: {
  heroCopy: ReactNode;
  checkoutReady: boolean;
  initialTask?: string;
}) {
  const [network, setNetwork] = useState<CapabilityNetwork>(paymentNetwork);
  const isTestnet = network === paymentNetwork;
  const { accountId, mode } = useWallet();
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);
  const [payment, setPayment] = useState<"idle" | "signing" | "submitting" | "unknown">("idle");
  const [paymentMessage, setPaymentMessage] = useState("");
  const [access, setAccess] = useState<OrderAccess | null>(null);
  const [order, setOrder] = useState<OrderStatus | null>(null);
  const [receiptMessage, setReceiptMessage] = useState("");
  const [readingReceipt, setReadingReceipt] = useState(false);
  const [receiptCandidate, setReceiptCandidate] = useState<OpenedReceipt | null>(null);
  const latestInput = useRef(0);
  const busy = useRef(false);
  const revealOrder = useRef(false);
  const attempt = useRef<Awaited<ReturnType<typeof signCheckout>> | null>(null);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve().then(() => {
      if (!mounted) return;
      try {
        const saved = restoreCheckout(sessionStorage);
        if (saved.access) setAccess((current) => current ?? saved.access);
        attempt.current = saved.attempt;
        if (attempt.current) {
          setPayment("unknown");
          setPaymentMessage("A saved payment needs confirmation. Resume it before starting another request.");
        }
      } catch { /* The current order can still be tracked without storage. */ }
    });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (access && revealOrder.current) {
      revealOrder.current = false;
      document.getElementById("order-receipt-section")?.focus();
    }
    if (!access) return;
    const controller = new AbortController();
    let next: ReturnType<typeof setTimeout> | undefined;

    async function checkOrder(handle: OrderAccess) {
      try {
        const response = await fetchOrder(handle, AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]));
        if (controller.signal.aborted) return;
        if (response.status === 404 || response.status === 401 || response.status === 403) {
          setPaymentMessage("This order is unavailable. Keep its order ID if you need to recover it.");
          return;
        }
        if (!response.ok) throw new Error("Status unavailable");
        const update: OrderStatus = await response.json();
        if (controller.signal.aborted) return;
        if (typeof update.status !== "string") throw new Error("Invalid order status");
        setOrder(update);
        if (update.result || ["delivered", "completed", "refunded", "failed", "cancelled"].includes(update.status)) return;
      } catch {
        if (controller.signal.aborted) return;
      }
      next = setTimeout(() => void checkOrder(handle), 4000);
    }

    void checkOrder(access);
    return () => {
      controller.abort();
      if (next) clearTimeout(next);
    };
  }, [access]);

  async function findServices(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current || attempt.current) return;
    const current = ++latestInput.current;
    const fields = new FormData(event.currentTarget);
    setResult(null);
    setPaymentMessage("");
    setPending(true);
    try {
      const response = await fetch("/api/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...Object.fromEntries(fields), network }),
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      const next: Result = await response.json();
      if (current === latestInput.current) setResult(next);
    } catch {
      if (current === latestInput.current) {
        setResult({ kind: "unavailable", message: "Could not check services. Try again in a moment." });
      }
    } finally {
      if (current === latestInput.current) setPending(false);
    }
  }

  function clearResult() {
    if (busy.current || attempt.current) return;
    if (pending || result) {
      latestInput.current++;
      setPending(false);
      setResult(null);
      setPaymentMessage("");
    }
  }

  function showOrder(handle: OrderAccess, status: OrderStatus) {
    let receiptSaved = false;
    try {
      sessionStorage.setItem(orderAccessKey, JSON.stringify({ orderId: handle.orderId, accessToken: handle.accessToken }));
      receiptSaved = true;
    } catch { /* In-memory order tracking still works. */ }
    revealOrder.current = true;
    setOrder(status);
    setAccess(handle);
    setPaymentMessage("");
    return receiptSaved;
  }

  async function importReceipt(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || busy.current || attempt.current) return;
    setReceiptCandidate(null);

    if (file.size > maxReceiptBytes) {
      setReceiptMessage("Choose a TaskRoute order receipt smaller than 4 KiB.");
      return;
    }

    busy.current = true;
    setReadingReceipt(true);
    setReceiptMessage("Checking your receipt…");
    try {
      const handle = parseOrderReceipt(await file.text(), window.location.origin);
      if (!handle) {
        setReceiptMessage("Use a valid TaskRoute receipt saved for this site.");
        return;
      }
      if (access?.orderId === handle.orderId && access.accessToken === handle.accessToken) {
        setReceiptMessage("This order is already open.");
        return;
      }
      const response = await fetchOrder(handle, AbortSignal.timeout(9000));
      if (response.status === 404 || response.status === 401 || response.status === 403) {
        setReceiptMessage("This receipt could not open an order on this server.");
        return;
      }
      if (!response.ok) throw new Error("Could not check receipt.");
      const opened: OrderStatus = await response.json();
      if (opened.id !== handle.orderId || typeof opened.status !== "string") throw new Error("Could not check receipt.");
      if (access) {
        setReceiptCandidate({ access: handle, order: opened });
        setReceiptMessage("Open order " + handle.orderId.slice(0, 10) + " instead of the current order?");
        return;
      }
      showOrder(handle, opened);
      setReceiptMessage("Order opened.");
    } catch {
      setReceiptMessage("Could not verify the order receipt. Try again in a moment.");
    } finally {
      busy.current = false;
      setReadingReceipt(false);
    }
  }

  async function pay() {
    if (busy.current) return;
    if (!attempt.current && !accountId) {
      await openWallet();
      return;
    }

    busy.current = true;
    setPaymentMessage("");
    try {
      if (!attempt.current) {
        if (!result?.quote || !accountId) return;
        setPayment("signing");
        attempt.current = mode === "metamask" ? await payWithMetaMask(result.quote, accountId) : await signCheckout(result.quote, accountId);
        if (attempt.current.header) {
          try { sessionStorage.setItem(pendingNativeKey, JSON.stringify(attempt.current)); } catch { /* Retry remains available on this page. */ }
        }
      }
      const submitted = attempt.current;
      setPayment("submitting");
      const submit = () => fetch(submitted.path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(submitted.header && { "PAYMENT-SIGNATURE": submitted.header }) },
        body: submitted.body,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
      let response = await submit();
      for (let check = 0; !submitted.header && response.status === 425 && check < 3; check++) {
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 1800));
        response = await submit();
      }
      const next: unknown = await response.json();
      if (response.status === 425 && !submitted.header) throw Error("Hedera is still indexing the payment.");
      if (response.status === 410 && submitted.header) {
        try { sessionStorage.removeItem(pendingNativeKey); } catch { /* Storage is optional. */ }
        attempt.current = null;
        setResult(null);
        throw new Error("This unpaid quote expired. Check services again.");
      }
      if (!response.ok || !orderAccess(next)) {
        const body = next && typeof next === "object" ? next as { message?: unknown; error?: unknown } : {};
        const message = typeof body.message === "string" ? body.message : body.error;
        throw new Error(typeof message === "string" ? message : "Checkout has not returned an order yet.");
      }
      const status = "status" in next && typeof next.status === "string" ? next.status : "processing";
      attempt.current = null;
      const saved = showOrder({ orderId: next.orderId, accessToken: next.accessToken }, { id: next.orderId, status });
      if (saved) {
        try { sessionStorage.removeItem(submitted.header ? pendingNativeKey : evmAttemptKey); } catch { /* The receipt is saved. */ }
      }
      setPayment("idle");
      setResult(null);
    } catch (error) {
      if (attempt.current) {
        setPayment("unknown");
        const reason = error instanceof Error ? error.message : "";
        setPaymentMessage((reason ? reason + " " : "") + (attempt.current.header ? "Retrying here resends the same signed payment." : "Retry checks the original payment in Hedera."));
      } else {
        setPayment("idle");
        const reason = error instanceof Error ? error.message : "Wallet signing didn't finish.";
        setPaymentMessage(reason);
      }
    } finally {
      busy.current = false;
    }
  }

  const processing = payment === "signing" || payment === "submitting";
  const fieldsLocked = payment !== "idle";

  return (
    <>
      <section className="hero" aria-labelledby="headline">
        <div className="hero-inner shell">
          {heroCopy}
          <div className="request-panel" id="request" tabIndex={-1}>
            <div className="request-heading">
              <div>
                <h2>New request</h2>
                <p>{isTestnet
                  ? checkoutReady ? "Check your price before connecting a wallet." : "Quote preview · checkout is unavailable here."
                  : "Browse live mainnet data for free."}</p>
              </div>
            </div>
            <form onSubmit={findServices} onChange={clearResult}>
              <div className="order-fields">
                <label htmlFor="request-network">Hedera network
                  <select id="request-network" value={network} disabled={fieldsLocked} onChange={(event) => {
                    const selected = event.target.value;
                    if (busy.current || attempt.current || !isCapabilityNetwork(selected)) return;
                    clearResult();
                    setNetwork(selected);
                  }}>
                    <option value="hedera:testnet">Testnet</option>
                    <option value="hedera:mainnet">Mainnet</option>
                  </select>
                </label>
              </div>
              <label className="task-label" htmlFor="task">What do you need done?</label>
              <textarea id="task" name="task" defaultValue={initialTask} placeholder="Describe the result you want…" aria-describedby="task-hint" required minLength={8} maxLength={1500} rows={4} disabled={fieldsLocked} />
              <p className="form-hint" id="task-hint">{isTestnet
                ? "Try a USD market snapshot, x402 directory CSV, or Hedera network exchange rate."
                : "Try an x402 directory CSV or the Hedera network exchange rate. Paid snapshots use testnet."}</p>
              {isTestnet && <div className="order-fields">
                <label htmlFor="deadline">Delivery deadline
                  <select id="deadline" name="deadline" defaultValue="asap" disabled={fieldsLocked}>
                    <option value="asap">As soon as possible</option>
                    <option value="hour">Within an hour</option>
                  </select>
                </label>
                <label htmlFor="maxPrice">Maximum price
                  <span className="price-field">
                    <input id="maxPrice" name="maxPrice" type="number" min="0.00000001" max="999999" step="0.00000001" placeholder="Paid jobs only" inputMode="decimal" disabled={fieldsLocked} />
                    <span>HBAR</span>
                  </span>
                </label>
              </div>}
              <button className="primary-button find-button" type="submit" disabled={pending || fieldsLocked || readingReceipt}>
                {pending ? "Checking services…" : "Find services"}
                <span aria-hidden="true">{pending ? "…" : "→"}</span>
              </button>
            </form>
            <details className="receipt-import">
              <summary>Open order receipt</summary>
              <label htmlFor="order-receipt">Choose an order receipt from your checkout</label>
              <input id="order-receipt" type="file" accept=".json,application/json" onChange={importReceipt} disabled={fieldsLocked || readingReceipt} />
              <p role="status">{receiptMessage}</p>
              {receiptCandidate && <div>
                <button className="outline-button" type="button" disabled={fieldsLocked || readingReceipt} onClick={() => {
                  if (busy.current || attempt.current) return;
                  showOrder(receiptCandidate.access, receiptCandidate.order);
                  setReceiptCandidate(null);
                  setReceiptMessage("Order opened.");
                }}>Switch to imported order</button>
                <button className="outline-button" type="button" onClick={() => {
                  setReceiptCandidate(null);
                  setReceiptMessage("Current order kept.");
                }}>Keep current order</button>
              </div>}
            </details>
            <div aria-live="polite">
              {result && <div className="result">
                {result.kind === "matched" && <strong>{result.capability}{result.format && " · " + result.format}</strong>}
                {result.quote && <>
                  <p>Fixed price <strong>{result.quote.amount} testnet HBAR</strong>{mode === "metamask" && " plus MetaMask network fees"}.</p>
                  <dl className="quote-terms">
                    {result.supplierPrice && <div><dt>Input · {result.supplier}</dt><dd>{result.supplierPrice}</dd></div>}
                    {result.buyerCap && <div><dt>Your cap</dt><dd>{result.buyerCap} test HBAR</dd></div>}
                    <div><dt>Wallet fee</dt><dd>{mode === "metamask" ? "Shown by MetaMask" : "Sponsored for native checkout"}</dd></div>
                    <div><dt>Quote expires</dt><dd><time dateTime={result.quote.expiresAt}>{readableTime(result.quote.expiresAt)}</time></dd></div>
                    <div><dt>Delivery deadline</dt><dd><time dateTime={result.quote.deliveryDeadline}>{readableTime(result.quote.deliveryDeadline)}</time></dd></div>
                  </dl>
                  <p>Includes one current USD snapshot and its source. TaskRoute reports when it retrieved the data. Failed delivery is reviewed for a refund to the paying account.</p>
                </>}
                {!result.quote && result.supplierPrice && <p>Supplier input · {result.supplier}: {result.supplierPrice}</p>}
                {!result.quote && !result.supplierPrice && result.supplierMinimum !== undefined &&
                  <p>Supplier price from {result.supplierMinimum} HBAR.</p>}
                {result.kind === "exchange-rate" && result.expiresAt && result.source && <>
                  <strong>{result.usdPerHbar} USD per HBAR</strong>
                  <p>Expires <time dateTime={result.expiresAt}>{readableTime(result.expiresAt)}</time> · <a className="text-link" href={result.source}>Hedera Mirror Node</a></p>
                </>}
                <p>{result.message}</p>
                {result.kind === "catalog" && result.csv && <button className="outline-button" type="button" onClick={() => {
                  const url = URL.createObjectURL(new Blob([result.csv!], { type: "text/csv;charset=utf-8" }));
                  const link = document.createElement("a");
                  link.href = url;
                  link.download = (result.network ?? paymentNetwork).replace(":", "-") + "-x402-catalog.csv";
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                }}>Download CSV</button>}
                {result.quote && <button className="outline-button" type="button" onClick={pay} disabled={processing || readingReceipt}>
                  {payment === "signing" ? "Review the payment in your wallet…" :
                    payment === "submitting" ? "Confirming payment…" :
                    payment === "unknown" ? "Retry the same payment" :
                    accountId ? "Pay " + result.quote.amount + " testnet HBAR" : "Connect wallet to pay"}
                </button>}
              </div>}
              {!result && payment === "unknown" && <button className="outline-button" type="button" onClick={pay}>Resume payment confirmation</button>}
              {paymentMessage && <p role="status">{paymentMessage}</p>}
            </div>
          </div>
        </div>
      </section>
      {access && <OrderReceipt access={access} order={order} />}
    </>
  );
}
