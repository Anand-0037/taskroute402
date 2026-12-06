import { usd, type JobPlan } from "@/lib/job-plan";
import styles from "./job-plan.module.css";

const statusLabel = { ready: "Available for a separate quote", "live-agent": "Listed offer · checkout unavailable", account: "API account estimate" } as const;

export function JobPlanView({ plan }: { plan: JobPlan }) {
  const direct = plan.supplierCostUsd;
  return (
    <section className={styles.plan} aria-label="Multi-agent job plan">
      <div className={styles.verdict} data-complete={false}>
        <span aria-hidden="true">!</span>
        <div>
          <strong>{plan.title}</strong>
          <p>{plan.verdict}</p>
        </div>
      </div>

      <details className={styles.stepDetails}>
        <summary>See {plan.steps.length} proposed supplier steps</summary>
      <ol className={styles.steps}>
        {plan.steps.map((step, index) => (
          <li key={step.id} className={styles.step}>
            <span className={styles.index}>{index + 1}</span>
            <div className={styles.what}>
              <strong>{step.title}</strong>
              <p>{step.output}</p>
            </div>
            <div className={styles.who}>
              <strong>{step.agent}</strong>
              {step.model && <code>{step.model}</code>}
              <span className={styles.badges}>
                <span className={styles.net}>{step.networkLabel}</span>
                <span className={styles.status} data-status={step.status}>{statusLabel[step.status]}</span>
              </span>
            </div>
            <div className={styles.cost}>
              <strong>{usd(step.costUsd)}</strong>
              <span>{step.priceLabel.trim() || step.evidence}</span>
              {step.alternatives > 0 && <span>{step.alternatives} backup {step.alternatives === 1 ? "agent" : "agents"}</span>}
            </div>
          </li>
        ))}
      </ol>
      </details>

      <dl className={styles.totals}>
        <div><dt>Indicative supplier costs</dt><dd>{usd(direct)}</dd></div>
        <div><dt>Illustrative markup ({Math.round(plan.marginRate * 100)}%)</dt><dd>{usd(plan.marginUsd)}</dd></div>
        <div className={styles.total}><dt>Illustrative combined price</dt><dd>{usd(plan.buyerPriceUsd)}
          {plan.buyerPriceHbar && <small> ≈ {plan.buyerPriceHbar} HBAR</small>}</dd></div>
      </dl>
      <p className={styles.why}>This is a sourcing preview, not a payable quote. A finished order would require up to {plan.separatePayments} supplier payments across {plan.networks.length} payment
        rails ({plan.networks.join(", ")}), verified handoffs, and output assembly. TaskRoute does not offer checkout for this combined job yet.</p>

      {plan.readyNow && <div className={styles.cta}>
        <a className="primary-button" href={"/?" + new URLSearchParams({ task: plan.readyNow.task, network: "hedera:testnet" }) + "#request"}>
          {plan.readyNow.label} <span aria-hidden="true">→</span>
        </a>
        <p>This quotes {plan.templateId === "ugc-video" ? "a script" : "launch copy"} separately. It does not order the full {plan.templateId === "ugc-video" ? "video" : "launch kit"}.</p>
      </div>}
      <p className={styles.checked}>Supplier data checked <time dateTime={plan.checkedAt}>{new Date(plan.checkedAt).toLocaleTimeString()}</time>
        {plan.usdPerHbar && <> · 1 HBAR = ${Number(plan.usdPerHbar).toFixed(4)} (Hedera network rate)</>}</p>
    </section>
  );
}
