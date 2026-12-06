"use client";

import { useState } from "react";
import { conditionalMarketExample, meetsThreshold, parseConditionalPolicy } from "@/lib/conditional-market";

const samplePolicy = parseConditionalPolicy(conditionalMarketExample)!;
const samplePrices = ["51000", "49000"] as const;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const threshold = usd.format(Number(samplePolicy.thresholdUsd));

export function ConditionalExample() {
  const [price, setPrice] = useState<(typeof samplePrices)[number]>(samplePrices[0]);
  const triggered = meetsThreshold(price, samplePolicy);
  const reading = usd.format(Number(price));

  return (
    <section className="conditional-example" id="sample-decision" tabIndex={-1} aria-label="Sample procurement decision">
      <h2>When would TaskRoute buy a second reading?</h2>
      <p>Example rule: Buy a second reading if BTC/USD is below {threshold}.</p>
      <div className="conditional-example-prices" role="group" aria-label="Choose a sample price">
        {samplePrices.map(sample => <button key={sample} type="button" aria-pressed={price === sample}
          onClick={() => setPrice(sample)}>{usd.format(Number(sample))}</button>)}
      </div>
      <div className="conditional-example-scale" data-triggered={triggered} aria-hidden="true">
        <div className="conditional-example-track"><span /></div>
        <span>{threshold} threshold</span>
      </div>
      <div className="conditional-example-outcome" role="status" aria-atomic="true">
        <span>{reading} sample reading</span>
        <strong>{triggered ? "Would request confirmation" : "Skip second source"}</strong>
      </div>
      <p className="conditional-example-note">Example prices only. No wallet, live data or payments.</p>
    </section>
  );
}
