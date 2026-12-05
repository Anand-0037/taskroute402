import { chmod, mkdir, writeFile } from "node:fs/promises";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export async function saveOrderReceipt(orderId: string, accessToken: string, origin?: string) {
  if (!uuid.test(orderId) || !/^[A-Za-z0-9_-]{43}$/.test(accessToken)) throw Error("Invalid order access details.");
  await mkdir(".local", { mode: 0o700, recursive: true });
  const path = ".local/order-" + orderId + ".json";
  await writeFile(path, JSON.stringify({ version: 1, network: "hedera:testnet", orderId, accessToken, origin }) + "\n", { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}
