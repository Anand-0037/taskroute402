export const evmChain = "0x128";
export const evmAddress = /^0x[\da-f]{40}$/i;
export const evmHash = /^0x[\da-f]{64}$/i;

export function evmPaymentData(id: string, proof: string) {
  return "0x7461736b726f757465" + id.replaceAll("-", "") + proof;
}

export function evmIntentMessage(id: string, proof: string, amount: string) {
  return [
    "TaskRoute 402 checkout",
    "Authorize this wallet to prepare a Hedera testnet checkout (chain 296).",
    "This signature does not move funds.",
    "Quote: " + id,
    "Amount (tinybars): " + amount,
    "Recovery commitment: " + proof,
  ].join("\n");
}
