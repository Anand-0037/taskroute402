# TaskRoute 402

TaskRoute 402 will let people and AI agents order work through one x402 endpoint. Buyers describe the task, set a budget and deadline, and receive a fixed quote. The seller agent pays suppliers on Hedera and delivers the finished result.

## Economics and evidence

The quote adds **0.01 HBAR** to the live supplier price. The worker rechecks supplier terms before it buys. The order ledger recognizes a testnet receipt after delivery. It also records confirmed supplier costs and refunds. An observed supplier debit still counts as a cost when no usable result was delivered.

One controlled testnet order received **0.02 test HBAR** and paid **0.01 test HBAR** to Oracle7. The **0.01 test HBAR spread** excludes operating costs. This test demonstrated settlement and fulfillment. Independent buyer revenue and commercial profitability remain unverified.

- [Controlled buyer payment](https://hashscan.io/testnet/transaction/1796402752.536938506)
- [Oracle7 supplier payment](https://hashscan.io/testnet/transaction/1796402757.007328233)

### Export the demo-period ledger

Run the operator export with database access and the seller account configured. The command only reads PostgreSQL and the public testnet Mirror Node. Select the full event window in UTC, with an inclusive start and an exclusive end. The historical window below is an example.

```sh
mkdir -p .local
npm run --silent demo:ledger -- --from 2026-12-04T15:00:00Z --to 2026-12-04T18:00:00Z > .local/demo-ledger.json
```

The export includes HashScan links, principal transfers, network fees split by payer, and unresolved references. Cash movements use consensus time. Earned testnet receipts use the recorded delivery time. A window can contain a cash receipt and the delivery can fall in a later window. The net transfer movement excludes operating costs and is not a profit figure. The report covers recorded TaskRoute order transactions for this seller. Treasury funding and direct supplier probes outside those orders are outside its scope.

- Use `--counterparties` with a private JSON array of records containing `orderId`, `classification` (`builder-controlled` or `independent-attested`), and an `evidence` note. Unlabeled orders remain unclassified. Attestation text stays out of the export. Testnet receipts are never real revenue.
- Use `--estimates` with a private JSON array of records containing `category` (`inference`, `hosting`, or `support`), `microUsd` as an integer string, and a `basis` note. One USD equals one million micro-USD. Missing estimates appear as null and stay separate from observed test HBAR amounts.
