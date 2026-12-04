import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { AccountCreateTransaction, Client, Hbar, PrivateKey } from "@hiero-ledger/sdk";

const folder = ".local";
const path = folder + "/testnet-wallets.json";

async function main() {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  let wallets: { buyer: string; seller: string; accessSecret: string; sellerId?: string };
  try {
    wallets = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    wallets = {
      buyer: PrivateKey.generateECDSA().toStringDer(),
      seller: PrivateKey.generateECDSA().toStringDer(),
      accessSecret: randomBytes(32).toString("hex"),
    };
    await writeFile(path, JSON.stringify(wallets), { mode: 0o600, flag: "wx" });
  }

  const buyer = PrivateKey.fromStringDer(wallets.buyer);
  const alias = "0x" + buyer.publicKey.toEvmAddress();
  if (process.argv[2] !== "--finish") {
    console.log(alias);
    return;
  }

  const mirror = "https://testnet.mirrornode.hedera.com/api/v1/accounts/";
  const lookup = await fetch(mirror + alias, { signal: AbortSignal.timeout(10000) });
  if (!lookup.ok) throw Error("The testnet buyer has not arrived in the mirror node yet.");
  const { account, balance } = await lookup.json();
  if (typeof account !== "string" || !/^0\.0\.\d+$/.test(account) || Number(balance?.balance) < 700_000_000) {
    throw Error("The testnet buyer needs at least 7 test HBAR to seed the isolated seller and pay for checkout.");
  }

  if (!wallets.sellerId) {
    const seller = PrivateKey.fromStringDer(wallets.seller);
    const client = Client.forTestnet().setOperator(account, buyer).setDefaultMaxTransactionFee(new Hbar(5));
    try {
      const receipt = await (await new AccountCreateTransaction().setKey(seller.publicKey)
        .setInitialBalance(new Hbar(1)).setMaxTransactionFee(new Hbar(5)).execute(client)).getReceipt(client);
      if (!receipt.accountId) throw Error("Seller account creation was not confirmed.");
      wallets.sellerId = receipt.accountId.toString();
      await writeFile(path, JSON.stringify(wallets), { mode: 0o600 });
    } finally {
      client.close();
    }
  }

  await writeFile(folder + "/testnet-buyer.env", [
    "HEDERA_BUYER_ACCOUNT_ID=" + account,
    "HEDERA_BUYER_PRIVATE_KEY=" + wallets.buyer,
  ].join("\n") + "\n", { mode: 0o600 });
  await writeFile(folder + "/testnet-seller.env", "HEDERA_SELLER_PRIVATE_KEY=" + wallets.seller + "\n", { mode: 0o600 });
  await writeFile(folder + "/testnet-web.env", [
    "HEDERA_SELLER_ACCOUNT_ID=" + wallets.sellerId,
    "ORDER_ACCESS_SECRET=" + wallets.accessSecret,
    "DATABASE_URL=postgresql://taskroute:taskroute-local@127.0.0.1:5443/postgres",
  ].join("\n") + "\n", { mode: 0o600 });
  console.log("Testnet accounts configured locally. Buyer " + account + ", seller " + wallets.sellerId);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not prepare testnet accounts.");
  process.exitCode = 1;
});
