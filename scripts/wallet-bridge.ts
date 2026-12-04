import { timingSafeEqual, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createInterface } from "node:readline/promises";
import { AccountId, Hbar, PrivateKey, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired } from "@x402/core/types";

const host = "127.0.0.1:4319";
const origins = new Set(["http://127.0.0.1:4318", "http://localhost:4318"]);
const network = "hedera:testnet";
const asset = "0.0.0";
const feePayer = "0.0.7162784";
const spendCap = 2_000_000n;
const accountPattern = /^0\.0\.[1-9]\d*$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

class BridgeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function parseAmount(amount: unknown) {
  if (typeof amount !== "string" || !/^0\.\d{1,8}$/.test(amount)) {
    throw new BridgeError(400, "Enter a decimal test HBAR quote amount.");
  }
  const tinybars = BigInt(amount.slice(2).padEnd(8, "0"));
  if (tinybars === 0n || tinybars > spendCap) {
    throw new BridgeError(400, "This signer is limited to 0.02 test HBAR per payment.");
  }
  return tinybars;
}

export function checkChallenge(required: PaymentRequired, resource: URL, seller: string, tinybars: bigint) {
  const chosen = required?.accepts?.[0];
  if (
    required?.x402Version !== 2 || required.resource?.url !== resource.href || required.accepts?.length !== 1 ||
    !chosen || chosen.scheme !== "exact" || chosen.network !== network || chosen.asset !== asset ||
    chosen.amount !== tinybars.toString() || chosen.payTo !== seller || chosen.extra?.feePayer !== feePayer ||
    chosen.extra?.assetTransferMethod !== "cryptoTransfer" || chosen.maxTimeoutSeconds !== 120
  ) {
    throw new BridgeError(409, "The testnet payment challenge does not match the displayed quote.");
  }
  return chosen;
}

function send(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

async function readSignRequest(request: IncomingMessage) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    throw new BridgeError(415, "Send the quote as JSON.");
  }

  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > 512) throw new BridgeError(413, "The quote request is too large.");
    chunks.push(bytes);
  }
  let input: { quoteId?: unknown; amount?: unknown } | null;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BridgeError(400, "The quote request is not valid JSON.");
  }
  if (typeof input?.quoteId !== "string" || !uuidPattern.test(input.quoteId)) {
    throw new BridgeError(400, "The quote reference is invalid.");
  }
  return { quoteId: input.quoteId, amount: parseAmount(input.amount) };
}

async function confirmInTerminal(amount: bigint, destination: string, quoteId: string) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(
      "Sign " + amount + " tinybars of TEST HBAR to " + destination + " for quote " + quoteId +
      "? Type yes to sign: ", { signal: AbortSignal.timeout(45_000) },
    );
    return answer.trim().toLowerCase() === "yes";
  } catch {
    return false;
  } finally {
    terminal.close();
  }
}

async function main() {
  const allowedFlags = process.argv.slice(2);
  const autoApprove = allowedFlags.length === 1 && allowedFlags[0] === "--approve-testnet";
  if (allowedFlags.length && !autoApprove) throw Error("Unknown bridge option.");
  if (!autoApprove && !process.stdin.isTTY) throw Error("Run the bridge in an interactive terminal to approve each payment.");

  const buyer = process.env.HEDERA_BUYER_ACCOUNT_ID?.trim() ?? "";
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID?.trim() ?? "";
  const credential = process.env.HEDERA_BUYER_PRIVATE_KEY?.trim() ?? "";
  if (!accountPattern.test(buyer) || !accountPattern.test(seller) || !credential ||
    buyer === seller || buyer === feePayer || seller === feePayer) {
    throw Error("Configure separate Hedera testnet buyer and seller accounts in the ignored local environment.");
  }
  let buyerKey: PrivateKey;
  try {
    buyerKey = PrivateKey.fromStringDer(credential);
  } catch {
    throw Error("The local Hedera testnet buyer key is not a valid DER key.");
  }

  const pairing = randomBytes(24).toString("hex");
  const expectedPairing = Buffer.from(pairing);
  const x402 = new x402HTTPClient(new x402Client());
  const signed = new Map<string, { amount: bigint; cardOrigin: string; paymentSignature: string; signedAt: number }>();
  let signing = false;
  let automaticSignaturesRemaining = autoApprove ? 1 : 0;

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 8_000 }, async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const origin = request.headers.origin;
    if (request.headers.host !== host || typeof origin !== "string" || !origins.has(origin)) {
      return send(response, 403, { message: "This bridge only serves the local TaskRoute website." });
    }

    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    const route = request.url;
    if (route !== "/account" && route !== "/sign") {
      return send(response, 404, { message: "Bridge route not found." });
    }
    if (request.method === "OPTIONS") {
      response.setHeader("Access-Control-Allow-Methods", route === "/account" ? "GET, OPTIONS" : "POST, OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-TaskRoute-Pairing");
      if (request.headers["access-control-request-private-network"] === "true") {
        response.setHeader("Access-Control-Allow-Private-Network", "true");
      }
      return response.writeHead(204).end();
    }
    const provided = request.headers["x-taskroute-pairing"];
    if (typeof provided !== "string" || !/^[a-f0-9]{48}$/.test(provided) ||
      !timingSafeEqual(Buffer.from(provided), expectedPairing)) {
      return send(response, 401, { message: "Pair this browser with the terminal code before continuing." });
    }
    if (request.method === "GET" && route === "/account") {
      return send(response, 200, { accountId: buyer, network });
    }
    if (request.method !== "POST" || route !== "/sign") {
      return send(response, 405, { message: "This request method is not supported." });
    }

    try {
      const { quoteId, amount } = await readSignRequest(request);
      const now = Date.now();
      for (const [id, record] of signed) {
        if (now - record.signedAt > 180_000) signed.delete(id);
      }
      const previouslySigned = signed.get(quoteId);
      if (previouslySigned) {
        if (previouslySigned.cardOrigin !== origin || previouslySigned.amount !== amount ||
            now - previouslySigned.signedAt > 90_000) {
          throw new BridgeError(409, "This quote already has a signing attempt. Check the order before trying again.");
        }
        return send(response, 200, { paymentSignature: previouslySigned.paymentSignature });
      }
      if (signing || signed.size >= 128) throw new BridgeError(409, "The wallet is handling another request. Try again shortly.");
      if (autoApprove && automaticSignaturesRemaining === 0) {
        throw new BridgeError(409, "The automatic local test signer has already signed its one allowed payment.");
      }

      signing = true;
      try {
        const resource = new URL("/api/checkout/" + quoteId, origin);
        const fetchChallenge = async () => {
          const result = await fetch(resource, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ accountId: buyer }),
            redirect: "error",
            signal: AbortSignal.timeout(8000),
          });
          if (result.status !== 402) throw new BridgeError(409, "This quote is unavailable or already used.");
          const required = x402.getPaymentRequiredResponse((name) => result.headers.get(name));
          const accepted = checkChallenge(required, resource, seller, amount);
          return { required, accepted };
        };

        const initial = await fetchChallenge();
        if (!autoApprove) {
          const approved = await confirmInTerminal(amount, seller, quoteId);
          if (!approved) throw new BridgeError(403, "The terminal user did not approve this payment.");
        }
        if (response.destroyed) return;

        const { required, accepted } = autoApprove ? initial : await fetchChallenge();
        const transfer = new TransferTransaction()
          .setTransactionId(TransactionId.generate(AccountId.fromString(feePayer)))
          .setNodeAccountIds([AccountId.fromString("0.0.3")])
          .setTransactionValidDuration(120)
          .setTransactionMemo("taskroute:" + quoteId)
          .setRegenerateTransactionId(false)
          .addHbarTransfer(buyer, Hbar.fromTinybars("-" + accepted.amount))
          .addHbarTransfer(seller, Hbar.fromTinybars(accepted.amount))
          .freeze();
        await transfer.sign(buyerKey);

        const headers = x402.encodePaymentSignatureHeader({
          x402Version: 2,
          resource: required.resource,
          accepted,
          payload: { transaction: Buffer.from(transfer.toBytes()).toString("base64") },
        });
        const paymentSignature = Object.entries(headers).find(([key]) => key.toLowerCase() === "payment-signature")?.[1];
        if (!paymentSignature) throw new BridgeError(502, "The SDK did not produce a v2 payment signature.");
        signed.set(quoteId, { amount, cardOrigin: origin, paymentSignature, signedAt: Date.now() });
        if (autoApprove) automaticSignaturesRemaining -= 1;
        return send(response, 200, { paymentSignature });
      } finally {
        signing = false;
      }
    } catch (error) {
      const status = error instanceof BridgeError ? error.status : 502;
      const message = error instanceof BridgeError ? error.message : "The local wallet could not prepare this testnet payment.";
      if (!response.destroyed) send(response, status, { message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(4319, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (autoApprove) {
    await mkdir(".local", { recursive: true, mode: 0o700 });
    const path = ".local/wallet-bridge-pairing-" + process.pid;
    await writeFile(path, pairing + "\n", { mode: 0o600, flag: "wx" });
    console.log("TaskRoute testnet wallet listening at http://" + host + ". Test pairing file: " + path);
  } else {
    console.log("TaskRoute testnet wallet listening at http://" + host + ". Pairing code: " + pairing);
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("/wallet-bridge.ts")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "The local signing bridge could not start.");
    process.exit(1);
  });
}
