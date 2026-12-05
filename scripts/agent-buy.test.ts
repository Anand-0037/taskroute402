import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { PrivateKey, Transaction, TransferTransaction } from "@hiero-ledger/sdk";

const run = promisify(execFile);
const cwd = process.cwd();
const loader = createRequire(resolve(cwd, "package.json")).resolve("tsx");
const client = resolve(cwd, "scripts/agent-buy.ts");
const id = "00000000-0000-4000-8000-000000000001";
const accessToken = "a".repeat(43);

test("the buyer rejects a changed seller and replays the exact saved payment after an interruption", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "taskroute-agent-test-"));
  const signatures: string[] = [];
  const requested: string[] = [];
  const checkout = "/api/checkout/" + id;
  let origin = "";
  let recipient = "0.0.2004";
  let settled = false;

  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requested.push(path);
    const json = (body: object) => response.setHeader("Content-Type", "application/json").end(JSON.stringify(body));
    switch (path) {
      case "/llms.txt":
        return response.end("- [Capabilities API](/api/capabilities): Approved capabilities.\n");
      case "/api/capabilities":
        return json({ network: "hedera:testnet", currency: "HBAR", quoteEndpoint: "/api/quote", capabilities: [{ id: "market-snapshot" }] });
      case "/api/quote":
        return json({ kind: "matched", quote: { id, amount: "0.02", currency: "HBAR", network: "hedera:testnet",
          expiresAt: new Date(Date.now() + 60_000).toISOString(), checkoutPath: checkout } });
      case checkout: {
        const signature = request.headers["payment-signature"];
        if (typeof signature === "string") {
          signatures.push(signature);
          settled = true;
          if (signatures.length === 1) return response.destroy();
          return json({ orderId: id, status: "paid", accessToken });
        }
        response.statusCode = 402;
        response.setHeader("PAYMENT-REQUIRED", Buffer.from(JSON.stringify({
          x402Version: 2, resource: { url: origin + checkout },
          accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", amount: "2000000", payTo: recipient,
            maxTimeoutSeconds: 120, extra: { feePayer: "0.0.2003", assetTransferMethod: "cryptoTransfer" } }],
        })).toString("base64"));
        return response.end();
      }
      case "/api/orders/" + id:
        if (request.headers.authorization === "Bearer " + accessToken && settled) {
          return json({ id, status: "delivered", result: { kind: "text", content: "Fixture market snapshot" } });
        }
        break;
    }
    response.statusCode = 404;
    return response.end();
  });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = "http://127.0.0.1:" + address.port;
    const env = { ...process.env, NODE_USE_ENV_PROXY: "0", HEDERA_BUYER_ACCOUNT_ID: "0.0.2001",
      HEDERA_SELLER_ACCOUNT_ID: "0.0.2002", HEDERA_X402_FEE_PAYER_ACCOUNT_ID: "0.0.2003",
      HEDERA_BUYER_PRIVATE_KEY: PrivateKey.generateED25519().toStringDer() };
    const args = ["--url", origin, "--max-hbar", "0.02", "Get a current ETH/USD market snapshot"];
    const buy = (extra: string[]) => run(process.execPath, ["--import", loader, client, ...args, ...extra],
      { env, cwd: directory, timeout: 12000 });

    await buy([]);
    assert.deepEqual(requested, ["/llms.txt", "/api/capabilities", "/api/quote"]);
    const paid = ["--pay", "--payment-file", "one-payment.json"];
    await assert.rejects(buy(paid), { stderr: /Hedera checkout accounts changed/ });
    assert.equal(signatures.length, 0);
    await assert.rejects(stat(resolve(directory, "one-payment.json")), { code: "ENOENT" });

    recipient = "0.0.2002";
    await assert.rejects(buy(paid), { stderr: /Payment was not confirmed/ });
    const attempt = JSON.parse(await readFile(resolve(directory, "one-payment.json"), "utf8"));
    assert.equal(attempt.signature, signatures[0]);
    const payment = JSON.parse(Buffer.from(attempt.signature, "base64").toString("utf8"));
    const transaction = Transaction.fromBytes(Buffer.from(payment.payload.transaction, "base64"));
    assert.ok(transaction instanceof TransferTransaction);
    assert.equal(transaction.transactionMemo, "taskroute:" + id);
    assert.deepEqual(transaction.hbarTransfersList.map(({ accountId, amount }) => [accountId.toString(), amount.toTinybars().toString()]),
      [["0.0.2001", "-2000000"], ["0.0.2002", "2000000"]]);

    requested.length = 0;
    const result = await buy(paid);
    assert.match(result.stdout, /Fixture market snapshot/);
    assert.deepEqual(requested, [checkout, "/api/orders/" + id]);
    assert.equal(signatures.length, 2);
    assert.equal(signatures[0], signatures[1]);
    const receipt = JSON.parse(await readFile(resolve(directory, ".local/order-" + id + ".json"), "utf8"));
    assert.equal(receipt.origin, origin);
    assert.doesNotMatch(result.stdout, new RegExp(accessToken));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
