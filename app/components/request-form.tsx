"use client";

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { openWallet, useWallet } from "@/lib/wallet-session";
import { evmAttemptKey, payWithMetaMask } from "@/lib/metamask";
import { signCheckout, type FixedQuote } from "@/lib/wallet-payment";
import { maxReceiptBytes, orderAccess, parseOrderReceipt, type OrderAccess } from "@/lib/wallet-receipt";

type Result = {
  kind: "matched" | "unavailable" | "invalid" | "budget";
  message: string;
  capability?: string;
  format?: string;
  supplierMinimum?: string;
  quote?: FixedQuote;
};

type OrderStatus = {
  id: string;
  status: string;
  result?: { kind: "text" | "svg" | "image"; content: string };
  failure?: string;
  transaction?: string;
  supplierTransaction?: string;
  refundTransaction?: string;
  amountPaid?: string;
  amountRefunded?: string;
};

const storageKey = "taskroute-testnet-order";
const pendingNativeKey = "taskroute-native-pending";

function savedAttempt(key: string) {
  const pending = JSON.parse(sessionStorage.getItem(key) ?? "null");
  const native = key === pendingNativeKey;
  const pathPattern = native ? /^\/api\/checkout\/[a-f0-9-]{36}$/ : /^\/api\/checkout\/[a-f0-9-]{36}\/evm$/;
  return pending && pathPattern.test(pending.path) && typeof pending.body === "string" &&
    typeof pending.header === "string" && Boolean(pending.header) === native
    ? { path: pending.path as string, body: pending.body as string, header: pending.header as string }
    : null;
}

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

const orderLabels: Record<string, string> = {
  quoted: "Quote ready",
  settling: "Waiting for Hedera confirmation",
  paid: "Payment confirmed",
  fulfilling: "Working on your request",
  delivered: "Delivered",
  needs_review: "Order needs review",
  refund_pending: "Refund pending",
  refunded: "Refunded",
};

function hbar(value: string) {
  if (!/^-?\d+$/.test(value)) return "—";
  const units = BigInt(value);
  const absolute = units < 0n ? -units : units;
  const whole = absolute / 100_000_000n;
  const fraction = (absolute % 100_000_000n).toString().padStart(8, "0").replace(/0+$/, "");
  return (units < 0n ? "-" : "") + whole.toLocaleString("en") + (fraction ? "." + fraction : "") + " HBAR";
}

export function RequestForm() {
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
  const attempt = useRef<Awaited<ReturnType<typeof signCheckout>> | null>(null);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve().then(() => {
      if (!mounted) return;
      try {
        const saved: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
        if (orderAccess(saved)) setAccess((current) => current ?? saved);
        attempt.current = savedAttempt(pendingNativeKey) ?? savedAttempt(evmAttemptKey);
        if (attempt.current) {
          setPayment("unknown");
          setPaymentMessage("A saved payment needs confirmation. Resume it before starting another request.");
        }
      } catch { /* The current order can still be tracked without storage. */ }
    });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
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
        body: JSON.stringify(Object.fromEntries(fields)),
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
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ orderId: handle.orderId, accessToken: handle.accessToken }));
    } catch { /* In-memory order tracking still works. */ }
    setOrder(status);
    setAccess(handle);
    setPaymentMessage("");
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
      const handle = parseOrderReceipt(await file.text());
      if (!handle) {
        setReceiptMessage("This file is not a valid TaskRoute testnet receipt.");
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
      try { sessionStorage.removeItem(submitted.header ? pendingNativeKey : evmAttemptKey); } catch { /* The order is still open. */ }
      showOrder({ orderId: next.orderId, accessToken: next.accessToken }, { id: next.orderId, status });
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
    <div className="request-panel" id="request" tabIndex={-1}>
      <div className="request-heading">
        <div>
          <h2>New request</h2>
          <p>Free to check. Payment comes later.</p>
        </div>
        <span className="chain"><span aria-hidden="true">H</span> Hedera testnet</span>
      </div>
      <form onSubmit={findServices} onChange={clearResult}>
        <label className="task-label" htmlFor="task">What do you need done?</label>
        <textarea id="task" name="task" placeholder="Describe the work and the result you want…" required minLength={8} maxLength={1500} rows={4} disabled={fieldsLocked} />
        <div className="order-fields">
          <label htmlFor="deadline">Delivery deadline
            <select id="deadline" name="deadline" defaultValue="" required disabled={fieldsLocked}>
              <option value="" disabled>Choose timing</option>
              <option value="hour">Within an hour</option>
              <option value="today">Within 8 hours</option>
              <option value="tomorrow">Within 24 hours</option>
            </select>
          </label>
          <label htmlFor="maxPrice">Maximum price
            <span className="price-field">
              <input id="maxPrice" name="maxPrice" type="number" min="0.00000001" max="999999" step="0.00000001" placeholder="0.00" inputMode="decimal" required disabled={fieldsLocked} />
              <span>HBAR</span>
            </span>
          </label>
        </div>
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
              <div><dt>Quote expires</dt><dd><time dateTime={result.quote.expiresAt}>{readableTime(result.quote.expiresAt)}</time></dd></div>
              <div><dt>Delivery deadline</dt><dd><time dateTime={result.quote.deliveryDeadline}>{readableTime(result.quote.deliveryDeadline)}</time></dd></div>
            </dl>
            <p>Includes one current USD snapshot and its source. TaskRoute reports when it retrieved the data. Failed delivery is reviewed for a refund to the paying account.</p>
          </>}
          {!result.quote && result.supplierMinimum !== undefined && <p>Supplier price from {result.supplierMinimum} HBAR.</p>}
          <p>{result.message}</p>
          {result.quote && <button className="outline-button" type="button" onClick={pay} disabled={processing || readingReceipt}>
            {payment === "signing" ? "Review the payment in your wallet…" :
              payment === "submitting" ? "Confirming payment…" :
              payment === "unknown" ? "Retry the same payment" :
              accountId ? "Pay " + result.quote.amount + " testnet HBAR" : "Connect wallet to pay"}
          </button>}
        </div>}
        {!result && payment === "unknown" && <button className="outline-button" type="button" onClick={pay}>Resume payment confirmation</button>}
        {paymentMessage && <p role="status">{paymentMessage}</p>}
        {access && <section className="result" aria-label="Order status">
          <strong>Your order</strong>
          <p>{order ? orderLabels[order.status] ?? order.status.replaceAll("_", " ") : "Checking status…"}</p>
          {order?.result?.content && <details open={order.result.kind === "text"}><summary>Order result</summary><pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{order.result.content}</pre></details>}
          {order?.failure && <p>{order.failure}</p>}
          <details>
            <summary>Payment details and receipt</summary>
            <p>Order reference {access.orderId.slice(0, 10)}</p>
            {order?.amountPaid && <p>Paid {hbar(order.amountPaid)} on Hedera testnet</p>}
            {order?.amountRefunded && <p>Refunded {hbar(order.amountRefunded)}</p>}
            {[["Buyer payment", order?.transaction], ["Supplier payment", order?.supplierTransaction], ["Refund", order?.refundTransaction]]
            .filter((entry): entry is [string, string] => typeof entry[1] === "string" && /^0\.0\.\d+[@-]\d+[.-]\d+$/.test(entry[1]))
            .map(([name, transaction]) => <p key={name}><a className="text-link" href={"/api/transactions/" + encodeURIComponent(transaction)} target="_blank" rel="noreferrer">{name} on HashScan</a></p>)}
          <button className="outline-button" type="button" onClick={() => {
            const receipt = { version: 1, network: "hedera:testnet", ...access };
            const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" }));
            const link = document.createElement("a");
            link.href = url;
            link.download = "taskroute-order-" + access.orderId + ".json";
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}>Download private order receipt</button>
          <p>Keep the receipt private. Anyone with it can reopen this order.</p>
          </details>
        </section>}
      </div>
    </div>
  );
}
