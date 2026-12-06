"use client";

import { acceptsConditionalTask, conditionalMarketId, matchesConditionalPolicy, parseConditionalPolicy, readConditionalPolicy, type ConditionalPolicy } from "@/lib/conditional-market";

import Link from "next/link";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { OrderReceipt, type OrderStatus } from "./order-receipt";
import { CatalogFilter, CatalogListings, CatalogResultActions } from "./catalog-results";
import { InlineSupplierShortlist, type SupplierDiscoveryResult } from "./inline-supplier-shortlist";
import type { TaskPlan, TaskPlanResult } from "@/lib/task-plan";
import type { CatalogListing } from "@/lib/catalog-listing";
import { openWallet, useWallet } from "@/lib/wallet-session";
import { estimateMetaMaskTotal, MetaMaskPaymentDeclined, payWithMetaMask } from "@/lib/metamask";
import { evmHash } from "@/lib/evm-checkout";
import { signCheckout, type FixedQuote } from "@/lib/wallet-payment";
import { backupCheckout, forgetCheckout, receiptPollDelay, remainingQuoteSeconds, restoreBackup, evmAttemptKey, maxReceiptBytes, orderAccess, orderAccessKey, parseOrderReceipt, pendingNativeKey, restoreCheckout, type OrderAccess, type PaymentAttempt } from "@/lib/wallet-receipt";

import { conditionalMarket, isCapabilityNetwork, lookupComposition, marketPairs, paymentNetwork, type CapabilityNetwork } from "@/lib/capabilities";
import { marketBriefPair } from "@/lib/market-brief";
import { JobPlanView } from "./job-plan";
import type { JobPlan } from "@/lib/job-plan";
import { isFreeLookup as isLookupKind, mayNeedOrderBudget, requestKind, requestNetworkHint, splitLookupRequest, splitTaskCommands, usesTextSupplier, withoutRequestNetwork } from "@/lib/request-kind";

import { requestsVideo } from "@/lib/video-task";
import { isScoutbookTask } from "@/lib/scoutbook-task";

type Result = {
  requiresTestnetConfirmation?: true;
  network?: CapabilityNetwork;
  retryable?: boolean;
  usdPerHbar?: string;
  expiresAt?: string;
  source?: string;
  supplier?: string;
  supplierPrice?: string;
  supplierPricingNote?: string;
  supplierDiscovery?: SupplierDiscoveryResult;
  inputSharing?: string;
  freshnessNote?: string;
  conditionalPolicy?: ConditionalPolicy;
  buyerCap?: string;
  estimatedTotal?: string;
  alternatives?: Array<{ label: string; task: string }>;
  work?: { deliverable: string; steps: string[] };
  procurement?: { selected: "oracle7" | "vouch" | null; candidates: Array<{
    provider: "oracle7" | "vouch"; status: string; costTinybars?: string;
  }> };
  estimate?: { operatingCost: string; operatingCostConfigured?: boolean; refundLoss: string; contribution: string };
  kind: "matched" | "clarify" | "unavailable" | "invalid" | "budget" | "catalog" | "catalog-search" | "exchange-rate" | "combined" | "job-plan";
  plan?: JobPlan;
  results?: Array<{ task: string; result: Result }>;
  complete?: boolean;
  csv?: string;
  query?: string;
  listings?: CatalogListing[];
  offers?: number;
  message: string;
  capability?: string;
  format?: string;
  supplierMinimum?: string;
  quote?: FixedQuote;
};

function snapshotTask(pair: string) {
  return "Get a current " + pair.replace("-", "/") + " market snapshot";
}

function downloadLookup(csv: string, network: CapabilityNetwork) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = network.replace(":", "-") + "-x402-catalog.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function FeeRate({ result }: { result: Result }) {
  if (!result.expiresAt || !result.source || !result.usdPerHbar) return null;
  return <>
    <strong>{result.usdPerHbar} USD per HBAR</strong>
    <p>Expires <time dateTime={result.expiresAt}>{readableTime(result.expiresAt)}</time> · <a className="text-link" href={result.source}>Hedera Mirror Node</a></p>
  </>;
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

function returnsApprovedPolicy(handle: OrderAccess, order: OrderStatus) {
  const expected = handle.conditionalPolicy;
  if (!expected) return true;
  if (order.capabilityId && order.capabilityId !== conditionalMarketId) return false;
  if (order.status === "delivered" && !matchesConditionalPolicy(expected, order.conditionalReceipt?.policy)) return false;
  // Older workers expose the policy only after they evaluate the trade.
  return [order.conditionalPolicy, order.conditionalReceipt?.policy]
    .every(policy => policy === undefined || matchesConditionalPolicy(expected, policy));
}

export function RequestForm({ heroCopy, snapshotReady, rhizoReady, conditionalReady, composedReady, mixedReady, refreshCheckout, checkoutChecking = false,
  checkoutCheckFailed, checkoutCheckedAt, checkoutBlocker, marketBriefEnabled, scoutbookReady, initialTask, initialNetwork = paymentNetwork }: {
  heroCopy: ReactNode;
  snapshotReady: boolean;
  conditionalReady: boolean;
  composedReady: boolean;
  mixedReady: boolean;
  rhizoReady: boolean;
  refreshCheckout?: () => void;
  checkoutChecking?: boolean;
  checkoutCheckFailed?: boolean;
  checkoutCheckedAt?: number;
  checkoutBlocker?: string | null;
  marketBriefEnabled: boolean;
  scoutbookReady: boolean;
  initialTask?: string;
  initialNetwork?: CapabilityNetwork;
}) {
  const [network, setNetwork] = useState<CapabilityNetwork>(initialNetwork);
  const [task, setTask] = useState(initialTask ?? "");
  const [testnetApprovedTask, setTestnetApprovedTask] = useState<string | null>(null);
  function updateTask(nextTask: string) {
    setTestnetApprovedTask(null);
    setTask(nextTask);
  }
  const [orderLimit, setOrderLimit] = useState("");
  const [showTerms, setShowTerms] = useState(false);
  const briefPair = marketBriefPair(task);
  const selectedPair = briefPair ?? marketPairs.find(pair => task === snapshotTask(pair));
  const kind = requestKind(task);
  const lookupSteps = splitLookupRequest(task);
  const isFreeLookup = lookupSteps ? lookupSteps.every(step => isLookupKind(step.kind)) : isLookupKind(kind);
  const namedNetwork = requestNetworkHint(task);
  const networkFromTask = isCapabilityNetwork(namedNetwork) ? namedNetwork : undefined;
  const testnetApproved = testnetApprovedTask === task;
  const catalogExport = !lookupSteps && kind === "catalog" && /\bcsv\b/i.test(task);
  const catalogSearch = !lookupSteps && kind === "catalog" && !catalogExport;
  const videoRequest = kind === "order" && requestsVideo(task);
  const independent = splitTaskCommands(task);
  const mixedOrder = !!lookupSteps && !isFreeLookup && lookupSteps.some(step =>
    step.kind === "order" && mayNeedOrderBudget(step.command));
  const paidComposition = !lookupSteps && independent?.length === 2 && independent.every(step => step.kind === "order") &&
    independent.some(step => mayNeedOrderBudget(step.command));
  const scoutbookOrder = isScoutbookTask(task);
  const scoutbookMixed = mixedOrder && lookupSteps.some(step => step.kind === "order" && isScoutbookTask(step.command));
  const scoutbookComposition = paidComposition && independent.some(step => isScoutbookTask(step.command));
  const scoutbookWithText = scoutbookComposition && independent.some(step =>
    usesTextSupplier(step.command) || /^(?:summari[sz]e|translate)\b/i.test(step.command));
  const marketOrder = mixedOrder || scoutbookOrder || !lookupSteps && !videoRequest && (paidComposition || mayNeedOrderBudget(task));
  const mainnetOrder = marketOrder && network === "hedera:mainnet";
  const requestNetwork = testnetApproved ? paymentNetwork : mainnetOrder ? network : networkFromTask ?? network;
  const paidNetwork = requestNetwork === paymentNetwork;
  const networkFixedByTask = networkFromTask === requestNetwork;
  const needsTextSupplier = usesTextSupplier(task) || !!briefPair;
  const showPaidFields = marketOrder && paidNetwork && (!needsTextSupplier || rhizoReady);
  const needsConditionalWorker = acceptsConditionalTask(task);
  const intakePaused = checkoutBlocker === "paused";
  const checkoutReady = !intakePaused && (scoutbookOrder ? scoutbookReady
    : scoutbookComposition ? scoutbookReady && (!scoutbookWithText || composedReady)
    : mixedOrder ? (scoutbookMixed ? scoutbookReady : mixedReady) : paidComposition ? composedReady : needsConditionalWorker ? conditionalReady
    : needsTextSupplier ? rhizoReady : snapshotReady);
  const submitLabel = lookupSteps && !mixedOrder ? isFreeLookup ? "Run lookups" : "Check availability" :
    catalogExport ? "Export CSV" : catalogSearch ? "Search listings" :
    !mixedOrder && kind === "exchange-rate" ? "Look up network rate" : showPaidFields && showTerms && checkoutReady && orderLimit ? "Check quote" :
    showPaidFields ? "Preview price" : "Check availability";
  const { accountId, mode } = useWallet();
  const [result, setResult] = useState<Result | null>(null);
  const [resultStartedInPreview, setResultStartedInPreview] = useState(false);
  const [pending, setPending] = useState(false);
  const [allowAssisted, setAllowAssisted] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [proposal, setProposal] = useState<TaskPlanResult | null>(null);
  const [payment, setPayment] = useState<"idle" | "signing" | "submitting" | "unknown">("idle");
  const [paymentMessage, setPaymentMessage] = useState("");
  const [metaMaskRecovery, setMetaMaskRecovery] = useState<"none" | "missing" | "recorded">("none");
  const [recoveryHash, setRecoveryHash] = useState("");
  const [access, setAccess] = useState<OrderAccess | null>(null);
  const [order, setOrder] = useState<OrderStatus | null>(null);
  const [receiptMessage, setReceiptMessage] = useState("");
  const [readingReceipt, setReadingReceipt] = useState(false);
  const [receiptCandidate, setReceiptCandidate] = useState<OpenedReceipt | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = resultRef.current;
    if (!result || !panel || document.hidden) return;
    const active = document.activeElement;
    if (active === document.body || formRef.current?.contains(active)) {
      panel.focus({ preventScroll: true });
      panel.scrollIntoView({ block: "nearest" });
    }
  }, [result]);
  const [rememberCheckout, setRememberCheckout] = useState(false);
  const [savedOnDevice, setSavedOnDevice] = useState(false);
  const [receiptCheck, setReceiptCheck] = useState<{ time?: string; state: "checking" | "current" | "retrying" | "unavailable" | "mismatch" }>({ state: "checking" });
  const [refreshCount, setRefreshCount] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [walletEstimate, setWalletEstimate] = useState<{ id: string; account: string; fee?: string; total?: string; error?: string } | null>(null);
  const activeQuote = result?.quote;
  useEffect(() => {
    if (!activeQuote) return;
    const tick = () => setSecondsLeft(remainingQuoteSeconds(activeQuote.expiresAt));
    const timer = setInterval(tick, 1000);
    window.addEventListener("focus", tick);
    return () => { clearInterval(timer); window.removeEventListener("focus", tick); };
  }, [activeQuote]);

  useEffect(() => {
    if (!checkoutReady || !activeQuote || !accountId || mode !== "metamask") return;
    let current = true;
    estimateMetaMaskTotal(activeQuote, accountId).then(
      values => { if (current) setWalletEstimate({ id: activeQuote.id, account: accountId, ...values }); },
      error => { if (current) setWalletEstimate({ id: activeQuote.id, account: accountId,
        error: error instanceof Error ? error.message : "Fee estimate unavailable." }); },
    );
    return () => { current = false; };
  }, [activeQuote, accountId, checkoutReady, mode]);
  const fee = walletEstimate?.id === activeQuote?.id && walletEstimate?.account === accountId ? walletEstimate : null;
  const quoteRequest = useRef<AbortController | null>(null);
  const planRequest = useRef<AbortController | null>(null);
  useEffect(() => () => { quoteRequest.current?.abort(); planRequest.current?.abort(); }, []);
  const busy = useRef(false);
  const revealOrder = useRef(false);
  const attempt = useRef<PaymentAttempt | null>(null);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve().then(() => {
      if (!mounted) return;
      try {
        let session: ReturnType<typeof restoreCheckout> = { access: null, attempt: null };
        try { session = restoreCheckout(sessionStorage); } catch { /* Try the opted-in device copy. */ }
        let backup: ReturnType<typeof restoreBackup> = null;
        try { backup = restoreBackup(localStorage); } catch { /* Session recovery still works. */ }
        const saved = session.attempt ? session : backup?.attempt ? backup : session.access ? session : backup;
        if (!saved) return;
        if (saved.attempt && saved.attempt.path === backup?.attempt?.path) setRememberCheckout(true);
        if (saved.access && saved.access.orderId === backup?.access?.orderId) setSavedOnDevice(true);
        if (saved.access) setAccess((current) => current ?? saved.access);
        attempt.current = saved.attempt;
        if (attempt.current) {
          setPayment("unknown");
          const missingHash = !attempt.current.header && !JSON.parse(attempt.current.body).hash;
          setMetaMaskRecovery(attempt.current.header ? "none" : missingHash ? "missing" : "recorded");
          setPaymentMessage(missingHash ? "Check MetaMask activity for the original transaction." :
            "A saved payment needs confirmation. Resume it before starting another request.");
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

    let failures = 0;
    let active = false;
    let stopped = false;
    const handle = access;
    async function checkOrder() {
      if (active || stopped || controller.signal.aborted) return;
      if (next) clearTimeout(next);
      active = true;
      try {
        const response = await fetchOrder(handle, AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]));
        if (controller.signal.aborted) return;
        if ([404, 401, 403].includes(response.status)) {
          setReceiptCheck({ time: new Date().toISOString(), state: "unavailable" });
          stopped = true;
          return;
        }
        if (!response.ok) throw Error("Status unavailable");
        const update: OrderStatus = await response.json();
        if (controller.signal.aborted) return;
        if (update.id !== handle.orderId || typeof update.status !== "string") throw Error("Invalid order status");
        if (!returnsApprovedPolicy(handle, update)) {
          setOrder(null);
          setReceiptCheck({ time: new Date().toISOString(), state: "mismatch" });
          stopped = true;
          return;
        }
        failures = 0;
        setOrder(update);
        setReceiptCheck({ time: new Date().toISOString(), state: "current" });
        stopped = ["delivered", "completed", "refunded", "failed", "cancelled"].includes(update.status);
      } catch {
        if (controller.signal.aborted) return;
        failures++;
        setReceiptCheck({ time: new Date().toISOString(), state: "retrying" });
      } finally { active = false; }
      if (!stopped && !controller.signal.aborted) next = setTimeout(checkOrder, receiptPollDelay(failures, document.hidden));
    }
    function foreground() { if (!document.hidden) void checkOrder(); }
    void checkOrder();
    window.addEventListener("online", foreground);
    document.addEventListener("visibilitychange", foreground);
    return () => {
      controller.abort();
      if (next) clearTimeout(next);
      window.removeEventListener("online", foreground);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, [access, refreshCount]);

  async function checkRequest(fields: Record<string, FormDataEntryValue>, selectedNetwork: CapabilityNetwork, confirmTestnet = false) {
    if (busy.current || attempt.current) return;
    quoteRequest.current?.abort();
    clearProposal();
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(35_000);
    quoteRequest.current = controller;
    setResult(null);
    setPaymentMessage("");
    setPending(true);
    const timedOut = "The quote check timed out. Your wallet was not charged. Retry when you are ready.";
    try {
      const response = await fetch("/api/quote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...fields, network: confirmTestnet ? "hedera:mainnet" : selectedNetwork,
          ...(confirmTestnet && { confirmTestnet: true }),
        }),
        redirect: "error",
        signal: AbortSignal.any([controller.signal, timeout]),
      });
      const next: Result | null = await response.json().catch(() => null);
      if (quoteRequest.current !== controller || controller.signal.aborted) return;
      if (response.status === 504 || response.status === 408 || timeout.aborted) {
        setResult({ kind: "unavailable", retryable: true, message: timedOut });
        return;
      }
      if (!response.ok || !next || typeof next.kind !== "string" || typeof next.message !== "string") {
        const retryable = response.status === 429 || response.status >= 500 || response.ok;
        const retryAfter = response.headers.get("Retry-After");
        const wait = response.status === 429 && retryAfter && /^[1-9]\d{0,2}$/.test(retryAfter)
          ? " Try again in " + retryAfter + " seconds." : "";
        const message = typeof next?.message === "string" ? next.message
          : response.status === 429 ? "The quote service is busy." : "No quote was available. Your wallet was not charged.";
        const validation = !retryable && (next?.kind === "invalid" || next?.kind === "clarify");
        setResult({ ...next, kind: validation ? next.kind : "unavailable", quote: undefined, retryable, message: message + wait });
        return;
      }
      const freeResult = next.kind === "catalog" || next.kind === "catalog-search" || next.kind === "exchange-rate" || next.kind === "combined";
      if (((freeResult || next.network) && next.network !== selectedNetwork) ||
          (next.quote && (next.quote.network !== paymentNetwork || selectedNetwork !== paymentNetwork))) {
        setResult({ kind: "unavailable", message: "The result did not match the selected Hedera network. Check the request again." });
        return;
      }
      if (next.kind === "combined" && (typeof next.complete !== "boolean" || !Array.isArray(next.results) ||
          next.results.length < 2 || next.results.length > lookupComposition.maximumSteps || next.results.some(step =>
            typeof step?.task !== "string" || !step.result || step.result.quote !== undefined ||
            !["catalog", "catalog-search", "exchange-rate", "unavailable"].includes(step.result.kind) ||
            (step.result.kind !== "unavailable" && step.result.network !== selectedNetwork)))) {
        setResult({ kind: "unavailable", retryable: true, message: "TaskRoute could not verify the combined results. Try again." });
        return;
      }
      if (next.quote && next.kind !== "matched") {
        setResult({ kind: "unavailable", retryable: true, message: "TaskRoute could not verify this quote. Check the request again." });
        return;
      }
      const expected = typeof fields.task === "string" ? parseConditionalPolicy(withoutRequestNetwork(fields.task)) : null;
      if ((next.kind === "matched" || next.kind === "budget") && (expected || next.conditionalPolicy) &&
          (!expected || !matchesConditionalPolicy(expected, next.conditionalPolicy))) {
        setResult({ kind: "unavailable", message: "The quote returned a different rule from your request. Edit the request and check a new quote." });
        return;
      }
      setSecondsLeft(next.quote ? remainingQuoteSeconds(next.quote.expiresAt) : null);
      setResultStartedInPreview(!checkoutReady);
      setResult(next);
    } catch {
      if (quoteRequest.current === controller && !controller.signal.aborted) {
        setResult({ kind: "unavailable", retryable: true, message: timeout.aborted
          ? timedOut : "TaskRoute could not reach the quote service. Check your connection and retry." });
      }
    } finally {
      if (quoteRequest.current === controller) {
        quoteRequest.current = null;
        setPending(false);
      }
    }
  }

  function clearProposal() {
    planRequest.current?.abort();
    planRequest.current = null;
    setProposal(null);
    setPlanning(false);
  }

  async function planRequestText() {
    if (busy.current || attempt.current || !formRef.current?.reportValidity()) return;
    quoteRequest.current?.abort();
    quoteRequest.current = null;
    setPending(false);
    setResult(null);
    setPaymentMessage("");
    clearProposal();
    const controller = new AbortController();
    planRequest.current = controller;
    setPlanning(true);
    try {
      const response = await fetch("/api/plan", {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
        body: JSON.stringify({ task, network: requestNetwork, allowExternal: allowAssisted }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      });
      const data: TaskPlanResult = await response.json();
      if (planRequest.current !== controller) return;
      if (data.kind === "proposed" && (!response.ok || data.plan?.network !== requestNetwork ||
          data.plan.version !== 1 || typeof data.plan.task !== "string" || !Array.isArray(data.plan.steps))) {
        throw Error("Invalid work plan.");
      }
      setProposal(data);
    } catch {
      if (planRequest.current === controller) setProposal({ kind: "unavailable", message: "Planning did not finish. Your wallet was not charged." });
    } finally {
      if (planRequest.current === controller) {
        planRequest.current = null;
        setPlanning(false);
      }
    }
  }

  function approvePlan(plan: TaskPlan) {
    if (!formRef.current || plan.network !== requestNetwork || busy.current || attempt.current) return;
    if (!formRef.current.reportValidity()) return;
    const fields = Object.fromEntries(new FormData(formRef.current));
    updateTask(plan.task);
    if (plan.paid) setShowTerms(true);
    void checkRequest({ ...fields, task: plan.task }, plan.network);
  }

  function findServices(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void checkRequest(Object.fromEntries(new FormData(event.currentTarget)), requestNetwork, testnetApproved);
  }

  function checkTestnetPrice() {
    const form = formRef.current;
    if (!result?.requiresTestnetConfirmation || !form || !form.reportValidity() || busy.current || attempt.current) return;
    const fields = Object.fromEntries(new FormData(form));
    setTestnetApprovedTask(task);
    setNetwork(paymentNetwork);
    void checkRequest(fields, paymentNetwork, true);
  }

  function prefillMarketRequest(pair: string, includeExplanation: boolean) {
    if (busy.current || attempt.current) return;
    clearResult();
    updateTask(includeExplanation ? "Get a " + pair.replace("-", "/") + " market brief" : snapshotTask(pair));
  }

  function chooseFollowup(nextTask: string) {
    if (busy.current || attempt.current) return;
    const hint = requestNetworkHint(nextTask);
    const selected = isCapabilityNetwork(hint) ? hint : requestNetwork;
    setNetwork(selected);
    updateTask(nextTask);
    setOrderLimit("");
    setShowTerms(false);
    // A changed scope always starts with a free check, even when the previous brief included a budget.
    void checkRequest({ task: nextTask }, selected);
  }

  function clearResult() {
    if (busy.current || attempt.current) return;
    clearProposal();
    if (pending || result) {
      quoteRequest.current?.abort();
      quoteRequest.current = null;
      setPending(false);
      setResult(null);
      setPaymentMessage("");
    }
  }

  function showOrder(handle: OrderAccess, status: OrderStatus, remember = false) {
    let receiptSaved = false;
    try {
      sessionStorage.setItem(orderAccessKey, JSON.stringify(handle));
      receiptSaved = true;
    } catch { /* In-memory order tracking still works. */ }
    let durable = false;
    if (remember) {
      try { backupCheckout(localStorage, handle.orderId, { access: handle, attempt: null }); durable = true; } catch { /* Keep any earlier recovery record. */ }
    }
    setSavedOnDevice(durable);
    setReceiptCheck({ state: "checking" });
    revealOrder.current = true;
    setOrder(status);
    setAccess(handle);
    setPaymentMessage("");
    return receiptSaved || durable;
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
      if (!returnsApprovedPolicy(handle, opened)) {
        setReceiptMessage("The server returned a different rule from this receipt. Keep the receipt and contact TaskRoute.");
        return;
      }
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
    if (busy.current || (!attempt.current && !checkoutReady)) return;
    if (!attempt.current && result?.quote && Date.now() >= Date.parse(result.quote.expiresAt)) {
      setSecondsLeft(0);
      setPaymentMessage("This quote expired. Refresh it to check the current price.");
      return;
    }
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
        const quote = { ...result.quote, conditionalPolicy: readConditionalPolicy(result.conditionalPolicy) ?? undefined };
        attempt.current = mode === "metamask" ? await payWithMetaMask(quote, accountId, rememberCheckout ? saved => {
          if (saved) backupCheckout(localStorage, quote.id, { access: null, attempt: saved });
          else forgetCheckout(localStorage, quote.id);
        } : undefined) : await signCheckout(quote, accountId);
        if (attempt.current.header) {
          try { sessionStorage.setItem(pendingNativeKey, JSON.stringify(attempt.current)); } catch { /* Retry remains available on this page. */ }
        }
      }
      const submitted = attempt.current;
      if (!submitted.header && !JSON.parse(submitted.body).hash) {
        if (!evmHash.test(recoveryHash.trim())) {
          setMetaMaskRecovery("missing");
          throw Error("Paste the original MetaMask transaction hash.");
        }
        submitted.body = JSON.stringify({ ...JSON.parse(submitted.body), hash: recoveryHash.trim() });
        setMetaMaskRecovery("recorded");
        try { sessionStorage.setItem(evmAttemptKey, JSON.stringify(submitted)); } catch { /* The original commitment remains saved. */ }
      }
      const orderId = submitted.path.split("/")[3];
      if (rememberCheckout) backupCheckout(localStorage, orderId, { access: null, attempt: submitted });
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
      const body = next && typeof next === "object" ? next as {
        message?: unknown; error?: unknown; paymentState?: unknown;
      } : {};
      if (response.status === 425 && !submitted.header) throw Error("Hedera is still indexing the payment.");
      const nativeUnsubmitted = submitted.header && [400, 409, 410, 422].includes(response.status) && body.paymentState === "not-submitted";
      const evmFailed = !submitted.header && response.status === 422 && body.paymentState === "failed-no-transfer";
      if (nativeUnsubmitted || evmFailed) {
        try { forgetCheckout(localStorage, orderId); } catch { /* Storage is optional. */ }
        try { sessionStorage.removeItem(submitted.header ? pendingNativeKey : evmAttemptKey); } catch { /* Storage is optional. */ }
        attempt.current = null;
        setMetaMaskRecovery("none");
        setRecoveryHash("");
        setResult(null);
        setPayment("idle");
        setPaymentMessage((typeof body.message === "string" ? body.message : "Payment was not submitted.") +
          " Check a new quote when you're ready.");
        return;
      }
      if (!submitted.header && response.status === 409 && next && typeof next === "object" &&
          "kind" in next && next.kind === "unmatched" && "transaction" in next && typeof next.transaction === "string") {
        attempt.current = null;
        try { forgetCheckout(localStorage, orderId); } catch { /* Storage is optional. */ }
        try { sessionStorage.removeItem(evmAttemptKey); } catch { /* The transfer remains recorded on the server. */ }
        setResult(null);
        setPayment("idle");
        setPaymentMessage("An additional transfer was recorded for review. Save its Hedera reference " +
          next.transaction + " and do not send another payment.");
        return;
      }
      if (!response.ok || !orderAccess(next)) {
        const message = typeof body.message === "string" ? body.message : body.error;
        throw new Error(typeof message === "string" ? message : "Checkout has not returned an order yet.");
      }
      const status = "status" in next && typeof next.status === "string" ? next.status : "processing";
      attempt.current = null;
      const saved = showOrder({ orderId: next.orderId, accessToken: next.accessToken,
        conditionalPolicy: submitted.conditionalPolicy }, { id: next.orderId, status }, rememberCheckout);
      if (saved) {
        try { sessionStorage.removeItem(submitted.header ? pendingNativeKey : evmAttemptKey); } catch { /* The receipt is saved. */ }
      }
      setPayment("idle");
      setRememberCheckout(false);
      setResult(null);
    } catch (error) {
      if (!attempt.current && mode === "metamask" && !(error instanceof MetaMaskPaymentDeclined)) {
        try { attempt.current = restoreCheckout(sessionStorage).attempt; } catch { /* Try the device copy. */ }
        if (!attempt.current && rememberCheckout && result?.quote) {
          try {
            const saved = restoreBackup(localStorage)?.attempt;
            if (saved?.path === result.quote.checkoutPath + "/evm") attempt.current = saved;
          } catch { /* No available recovery copy. */ }
        }
      }
      if (attempt.current) {
        setPayment("unknown");
        setMetaMaskRecovery(attempt.current.header ? "none" : JSON.parse(attempt.current.body).hash ? "recorded" : "missing");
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
  const quoteStatus = pending ? "Checking request…" :
    result?.kind === "job-plan" ? "Job plan ready" :
    result?.kind === "unavailable" ? "Request unavailable" :
      result?.kind === "matched" && result.quote ? secondsLeft === 0 ? "Quote expired" : "Quote received" :
        result?.kind === "matched" && result.estimatedTotal ? "Estimate ready" : "";


  return (
    <>
      <section className="hero" aria-labelledby="headline">
        <div className="hero-inner shell">
          {heroCopy}
          <div className="request-panel" id="request" tabIndex={-1}>
            <div className="request-heading">
              <div>
                <h2>New request</h2>
                <p>{isFreeLookup ? "Free lookup. No wallet needed." : "Describe the job. Checking availability is free."}</p>
              </div>
            </div>
            <form ref={formRef} onSubmit={findServices} onChange={clearResult}>
              {!showPaidFields && <div className="order-fields">
                <label htmlFor="request-network">Hedera network
                  <select id="request-network" value={requestNetwork} disabled={fieldsLocked || networkFixedByTask} onChange={(event) => {
                    const selected = event.target.value;
                    if (busy.current || attempt.current || !isCapabilityNetwork(selected)) return;
                    setTestnetApprovedTask(null);
                    setNetwork(selected);
                  }}>
                    <option value="hedera:testnet">Testnet</option>
                    <option value="hedera:mainnet">Mainnet</option>
                  </select>
                  <span className="form-hint">{networkFixedByTask ? "Network from your request." : "Both networks support free lookups. Checkout uses Hedera testnet."}</span>
                </label>
              </div>}
              <label className="task-label" htmlFor="task">{catalogSearch ? "Search Hedera x402 listings" : "What do you need done?"}</label>
              {marketOrder && paidNetwork && !mixedOrder && !paidComposition && !needsTextSupplier && !needsConditionalWorker && !scoutbookOrder && !result?.alternatives?.length && <div className="pair-picker" role="group" aria-label="Prefill a market snapshot request">
                {marketPairs.map(pair => <button key={pair} type="button" disabled={fieldsLocked}
                  aria-pressed={selectedPair === pair}
                  onClick={() => prefillMarketRequest(pair, !!briefPair)}>{pair.replace("-", "/")}</button>)}
              </div>}
              {marketBriefEnabled && selectedPair && paidNetwork && !isFreeLookup && <label className="brief-option">
                <input type="checkbox" checked={!!briefPair} disabled={fieldsLocked}
                  onChange={event => prefillMarketRequest(selectedPair, event.target.checked)} />
                Include a short explanation
              </label>}
              <textarea id="task" name="task" value={task} onChange={(event) => updateTask(event.target.value)} placeholder="Enter a task" aria-describedby="task-hint" required minLength={2} maxLength={1500} rows={4} disabled={fieldsLocked} />
              <p className="form-hint" id="task-hint">{catalogSearch
                ? "A domain query matches endpoint hosts in the x402 catalogs."
                : catalogExport ? "Export the advertised payment terms and pricing evidence as a CSV."
                : mixedOrder ? "TaskRoute runs the lookups before buying the paid input."
                : scoutbookOrder ? "Get up to five source links with supplier-reported deadlines."
                : scoutbookComposition ? "Get the original shortlist and the other requested result under one price."
                : kind === "exchange-rate" ? "See the HBAR-to-USD conversion Hedera uses for network fees."
                : usesTextSupplier(task) ? rhizoReady
                  ? "Short text on Hedera testnet. Your prompt goes to the supplier after payment."
                  : "Text work is unavailable while its supplier is paused. Check availability for another route."
                : showPaidFields ? "Leave the order limit blank to preview the price."
                : "Include any requirements the result must meet."}</p>
              {showPaidFields && <button className="terms-toggle" type="button" aria-expanded={showTerms}
                aria-controls="order-terms" disabled={fieldsLocked} onClick={() => {
                  clearResult();
                  setShowTerms(!showTerms);
                  if (showTerms) setOrderLimit("");
                }}>{showTerms ? "Hide budget and deadline" : "Set a budget and deadline"}</button>}
              <div id="order-terms" className="order-fields" hidden={!showPaidFields || !showTerms}>
                <label htmlFor="deadline">Delivery deadline
                  <select id="deadline" name="deadline" defaultValue="asap" disabled={fieldsLocked || !showPaidFields || !showTerms}>
                    <option value="asap">Within 15 minutes</option>
                    <option value="hour">Within an hour</option>
                    <option value="today">Within 8 hours</option>
                    <option value="tomorrow">Within 24 hours</option>
                  </select>
                </label>
                <label htmlFor="maxPrice">Order limit, excluding wallet fees
                  <span className="price-field">
                    <input id="maxPrice" name="maxPrice" type="number" value={orderLimit} onChange={event => setOrderLimit(event.target.value)} min="0.00000001" max="999999" step="0.00000001" placeholder="Your HBAR limit" inputMode="decimal" disabled={fieldsLocked || !showPaidFields || !showTerms} />
                    <span>HBAR</span>
                  </span>
                </label>
              </div>
              {showPaidFields && showTerms && <p className="form-hint">Limits are in test HBAR. MetaMask adds its network fee separately.</p>}
              {testnetApproved && <p className="form-hint">Checking prices on Hedera Testnet as requested.</p>}
              {showPaidFields && checkoutChecking && <p className="form-hint" role="status">Checking payment availability…</p>}
              {(showPaidFields || (intakePaused && paidNetwork && !isFreeLookup)) && !checkoutChecking && !checkoutReady &&
                <p className="form-hint checkout-notice">
                <strong>{intakePaused ? "New paid orders paused" : "Quote preview"}</strong> · {intakePaused
                  ? "Price previews and existing order recovery are available."
                  : checkoutCheckFailed ? "Could not check checkout status. You can still preview the price."
                  : checkoutBlocker === "reserve" ? "The seller needs more test HBAR to cover delivery and refunds."
                  : checkoutBlocker === "reserve_unverified" ? "The seller’s available funds could not be verified."
                  : checkoutBlocker === "facilitator" ? "The Hedera payment facilitator is temporarily unavailable."
                  : checkoutBlocker === "worker" ? "The order worker is temporarily unavailable. You can still preview a price."
                  : (scoutbookOrder || scoutbookMixed) ? "Opportunity shortlist checkout is unavailable."
                  : needsConditionalWorker && snapshotReady ? "Conditional checkout is currently unavailable. You can try a price preview."
                  : needsTextSupplier && snapshotReady ? "The text supplier is unavailable for checkout." : "Hedera testnet checkout is unavailable."}
                {refreshCheckout && <> <button className="text-link" type="button" onClick={refreshCheckout}>Refresh status</button></>}
                {checkoutCheckedAt && <small className="status-time">Checked <time dateTime={new Date(checkoutCheckedAt).toISOString()}>
                  {new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(checkoutCheckedAt)}
                </time></small>}
              </p>}
              {!result?.requiresTestnetConfirmation && <button className="primary-button find-button" type="submit" disabled={pending || fieldsLocked || readingReceipt}>
                {pending ? "Checking…" : submitLabel}
                <span aria-hidden="true">{pending ? "…" : "→"}</span>
              </button>}
            </form>
            <p className="quote-status" role="status">{quoteStatus}</p>
            <details className="receipt-import">
              <summary>Plan an unfamiliar request</summary>
              <label className="form-hint">
                <input type="checkbox" checked={allowAssisted} disabled={fieldsLocked || planning}
                  onChange={event => setAllowAssisted(event.target.checked)} /> Allow assisted planning
              </label>
              <p className="form-hint">With permission, TaskRoute can send your request to Groq or Google Gemini for interpretation. Use public or non-sensitive text.</p>
              <button type="button" className="outline-button" disabled={fieldsLocked || pending || planning || readingReceipt}
                onClick={planRequestText}>{planning ? "Planning…" : "Plan this request"}</button>
            </details>
            <div aria-live="polite">
              {proposal?.kind === "proposed" ? <section className="result" aria-label="Proposed work plan">
                <strong>{proposal.plan.objective}</strong>
                <p>{proposal.plan.task}</p>
                <ol>{proposal.plan.steps.map(step => <li key={step.id}>
                  {step.label} <strong>{step.charge === "conditional" ? " · Conditional purchase" :
                    step.charge === "required" ? " · Paid input" : ""}</strong>
                </li>)}</ol>
                <p>{proposal.plan.paid ? "Check the live supplier terms and fixed price before paying." : "This lookup needs no wallet."}</p>
                <button type="button" className="outline-button" disabled={fieldsLocked || readingReceipt}
                  onClick={() => approvePlan(proposal.plan)}>{proposal.plan.paid ? "Approve plan and check quote" : "Run this lookup"}</button>
              </section> : proposal && <p>{proposal.message}</p>}
              {result && <div className="result request-result" ref={resultRef} tabIndex={-1} role="region" aria-label="Request result">
                {result.work && <><p className="form-hint">Request understood</p><strong>{result.work.deliverable}</strong></>}
                {!result.work && result.kind === "matched" && <strong>{result.capability}{result.format && " · " + result.format}</strong>}
                {result.inputSharing && <p>{result.inputSharing}</p>}
                {result.supplierPricingNote && <p>{result.supplierPricingNote}</p>}
                {result.conditionalPolicy && <section aria-label="When TaskRoute pays a supplier">
                  <p><strong>Your rule</strong> · BTC/USD {result.conditionalPolicy.direction} ${result.conditionalPolicy.thresholdUsd}</p>
                  <dl className="quote-terms">
                    <div><dt>Kraken meets the rule</dt><dd>Buy an Oracle7 confirmation. Flag any disagreement or incompatible observation times for review.</dd></div>
                    <div><dt>Kraken does not meet the rule</dt><dd>Skip Oracle7. Supplier spend is 0 test HBAR.</dd></div>
                  </dl>
                  <p>{result.quote ? "Your fixed order price covers either outcome."
                    : "TaskRoute checks supplier availability and price before offering checkout."}</p>
                </section>}
                {result.freshnessNote && <p><strong>Data freshness</strong> {result.freshnessNote}</p>}
                {result.quote && <>
                  <p>Fixed price <strong>{result.quote.amount} testnet HBAR</strong>{mode === "metamask" && " plus MetaMask network fees"}.</p>
                  <dl className="quote-terms">
                    {result.supplierPrice && <div><dt>Input · {result.supplier}</dt><dd>{result.supplierPrice}</dd></div>}
                    {result.buyerCap && <div><dt>Order limit, excluding wallet fees</dt><dd>{result.buyerCap} test HBAR</dd></div>}
                    <div><dt>Wallet fee</dt><dd>{mode === "metamask" ? fee?.fee ? fee.fee + " test HBAR (estimate)" : fee?.error ?? (checkoutReady ? "Estimating…" : "Estimate unavailable while checkout is paused") : mode === "native" ? "Sponsored for native checkout" : "Native checkout is sponsored. MetaMask adds a network fee."}</dd></div>
                    {fee?.total && mode === "metamask" && <div><dt>Estimated wallet total</dt><dd>{fee.total} test HBAR. Confirm the final fee in MetaMask.</dd></div>}
                    <div><dt>Quote expires</dt><dd><time dateTime={result.quote.expiresAt}>{readableTime(result.quote.expiresAt)}</time>{secondsLeft !== null && <span aria-live="off">{secondsLeft > 0 ? " (" + secondsLeft + "s remaining)" : " · Expired"}</span>}</dd></div>
                    <div><dt>Delivery deadline</dt><dd><time dateTime={result.quote.deliveryDeadline}>{readableTime(result.quote.deliveryDeadline)}</time></dd></div>
                  </dl>
                  {checkoutReady && !fieldsLocked && secondsLeft !== 0 && <label className="form-hint"><input type="checkbox" checked={rememberCheckout}
                    onChange={e => setRememberCheckout(e.target.checked)} /> Recover this checkout for 24 hours after closing the tab, using this browser profile and site.</label>}
                  {checkoutReady && !fieldsLocked && secondsLeft !== 0 && <p className="form-hint">{rememberCheckout
                    ? "Use a private browser profile. Anyone with access to it can resume this payment or open the receipt."
                    : "Keep this tab open through payment. Download the private receipt once your order opens."}</p>}
                  <p>Failed delivery is reviewed for a refund to the paying account.</p>
                </>}
                {mode === "metamask" && result.quote && fee?.fee && Number(fee.fee) >= Number(result.quote.amount) &&
                  <p className="form-hint">The estimated MetaMask fee is at least as much as the work. HashPack and Kabila offer sponsored checkout when available.</p>}
                {result.estimate && !result.estimate.operatingCostConfigured &&
                  <p className="form-hint">This estimate excludes unconfigured operating expenses. It cannot establish profit.</p>}
                {!result.quote && result.estimatedTotal && <p>Estimated order total <strong>{result.estimatedTotal} test HBAR</strong>.</p>}
                {!result.quote && result.supplierPrice && <p>Supplier input · {result.supplier}: {result.supplierPrice}</p>}
                {!result.quote && !result.supplierPrice && result.supplierMinimum !== undefined &&
                  <p>Supplier price from {result.supplierMinimum} HBAR.</p>}
                {result.kind === "exchange-rate" && <FeeRate result={result} />}
                {result.kind === "job-plan" && result.plan && <JobPlanView plan={result.plan} />}
                {result.work && <details>
                  <summary>{result.estimate ? "How TaskRoute priced this request" : "Work requested"}</summary>
                  <ol>{result.work.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
                  {result.procurement && <ul>{result.procurement.candidates.map(candidate => <li key={candidate.provider}>
                    {candidate.provider === "oracle7" ? "Oracle7" : "Vouch"} · {candidate.provider === result.procurement?.selected
                      ? "selected" : ({
                        eligible: "eligible", unavailable: "unavailable", "insufficient-balance": "insufficient supplier funds",
                        expired: "quote expired", conflict: "incompatible settlement accounts",
                      } as Record<string, string>)[candidate.status] ?? "ineligible"}
                    {candidate.costTinybars !== undefined && " · " + new Intl.NumberFormat(undefined, { maximumFractionDigits: 8 })
                      .format(Number(candidate.costTinybars) / 100_000_000) + " test HBAR" +
                      (candidate.provider === "vouch" ? " equivalent (estimate)" : "")}
                  </li>)}</ul>}
                  {result.estimate && <p>{result.estimate.operatingCostConfigured
                    ? "Estimated operating cost: " + result.estimate.operatingCost + " test HBAR. "
                    : "Operating cost is unconfigured. "}
                    Refund-loss allowance: {result.estimate.refundLoss} test HBAR. Estimated contribution
                    {result.estimate.operatingCostConfigured ? " after configured costs: " : " before operating costs: "}
                    {result.estimate.contribution} test HBAR.</p>}
                </details>}
                {(result.kind === "catalog" || result.kind === "catalog-search" || result.kind === "exchange-rate" || result.kind === "combined") && <p>Free lookup. No wallet or payment required.</p>}
                {result.kind === "matched" && !result.quote && result.estimatedTotal && checkoutReady && resultStartedInPreview
                  ? <p>Checkout is available. {orderLimit ? "Check the quote again for a fixed price." : "Set a budget and deadline to check a fixed price."}</p>
                  : result.kind === "clarify" ? <strong>{result.message}</strong> : result.kind === "job-plan" ? null : <p>{result.message}</p>}
                {result.supplierDiscovery && !result.quote &&
                  <InlineSupplierShortlist discovery={result.supplierDiscovery} selectedNetwork={requestNetwork} />}
                {result.requiresTestnetConfirmation && <button className="primary-button" type="button"
                  onClick={checkTestnetPrice} disabled={fieldsLocked || readingReceipt}>Check Testnet price</button>}
                {!!result.alternatives?.length && <div className="quote-alternatives" aria-label="Free follow-up checks">
                  {result.alternatives.map(({ label, task }) => <button className="outline-button" type="button" key={task}
                    disabled={fieldsLocked || readingReceipt} onClick={() => chooseFollowup(task)}>{label}</button>)}
                </div>}
                {result.kind === "combined" && <ol className="combined-lookup-results">
                  {result.results?.map(({ task, result: step }, index) => <li key={index}>
                    <strong>{task}</strong>
                    <p>{step.message}</p>
                    {step.kind === "exchange-rate" && <FeeRate result={step} />}
                    {step.kind === "catalog-search" && <CatalogListings listings={step.listings ?? []} />}
                    {step.kind === "catalog" && step.csv && <button type="button" className="outline-button"
                      onClick={() => downloadLookup(step.csv!, result.network ?? requestNetwork)}>Download results CSV</button>}
                  </li>)}
                </ol>}
                {result.kind === "catalog-search" && <>
                  <CatalogResultActions network={result.network ?? requestNetwork} query={result.query ?? ""} total={result.offers ?? 0}
                    shown={result.listings?.length ?? 0} preview />
                  <CatalogFilter network={result.network ?? requestNetwork} query={result.query ?? ""} />
                  <CatalogListings listings={result.listings ?? []} />
                </>}
                {result.retryable && !needsConditionalWorker && <button type="button" className="outline-button" disabled={fieldsLocked || readingReceipt}
                  onClick={() => formRef.current?.requestSubmit()}>Retry quote check</button>}
                {result.kind === "unavailable" && !result.requiresTestnetConfirmation && needsConditionalWorker &&
                  <Link className="text-link" href={initialTask && acceptsConditionalTask(initialTask)
                    ? "#sample-decision" : conditionalMarket.page + "#sample-decision"}>View sample decision</Link>}
                {result.kind === "catalog" && result.csv && <button className="outline-button" type="button"
                  onClick={() => downloadLookup(result.csv!, result.network ?? requestNetwork)}>Download CSV</button>}
                {result.quote && secondsLeft !== 0 && !fieldsLocked && !checkoutReady && !intakePaused &&
                  <p className="form-hint">Checkout is paused for this quote.</p>}
                {result.quote && secondsLeft === 0 && !fieldsLocked
                  ? <button type="button" className="outline-button" onClick={() => formRef.current?.requestSubmit()}>Refresh quote</button>
                  : result.quote && (checkoutReady || fieldsLocked) && <button className="outline-button" type="button" onClick={pay} disabled={processing || readingReceipt}>
                  {payment === "signing" ? "Review the payment in your wallet…" :
                    payment === "submitting" ? "Confirming payment…" :
                    payment === "unknown" ? "Retry the same payment" :
                    accountId ? "Pay " + result.quote.amount + " testnet HBAR" : "Connect wallet to pay"}
                </button>}
              </div>}
              {payment === "unknown" && metaMaskRecovery === "missing" && <label htmlFor="recovery-hash">
                Original MetaMask transaction hash
                <input id="recovery-hash" value={recoveryHash} onChange={(event) => setRecoveryHash(event.target.value)}
                  maxLength={66} spellCheck={false} autoComplete="off" />
              </label>}
              {!result && payment === "unknown" && <button className="outline-button" type="button" onClick={pay}>Resume payment confirmation</button>}
              {payment === "unknown" && metaMaskRecovery === "recorded" &&
                <button className="outline-button" type="button" onClick={() => {
                  const pending = attempt.current;
                  if (!pending || pending.header) return;
                  const { secret, hash } = JSON.parse(pending.body);
                  pending.body = JSON.stringify({ secret });
                  setRecoveryHash(hash ?? "");
                  setMetaMaskRecovery("missing");
                  try { sessionStorage.setItem(evmAttemptKey, JSON.stringify(pending)); } catch { /* Recover in this tab. */ }
                }}>Edit transaction hash</button>}
              {paymentMessage && <p role="status">{paymentMessage}</p>}
            </div>
            <nav className="request-tools" aria-label="Free Hedera tools">
              <Link href={`/capabilities/x402-directory?network=${encodeURIComponent(requestNetwork)}#catalog-search-title`}>Search supplier listings</Link>
              <Link href={`/?capability=network-exchange-rate&network=${encodeURIComponent(requestNetwork)}#request`}>Look up network rate</Link>
            </nav>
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
          </div>
        </div>
      </section>
      {access && <OrderReceipt access={access} order={order} check={receiptCheck} onRefresh={() => {
        setReceiptCheck(previous => ({ ...previous, state: "checking" }));
        setRefreshCount(count => count + 1);
      }} onForget={savedOnDevice ? () => {
        try { forgetCheckout(localStorage, access.orderId); setSavedOnDevice(false); } catch { /* Browser storage unavailable. */ }
      } : undefined} />}
    </>
  );
}
