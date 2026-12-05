import { marketAssets } from "./capabilities";

export function marketBriefPair(task: string) {
  const request = task.trim().replace(/\s+/g, " ").replace(/[.!?]$/, "")
    .replace(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, "");
  const asset = "(hbar|hedera|btc|bitcoin|eth|ethereum|sol|solana|usdc)(?:[/-]usd)?";
  const brief = new RegExp("^(?:(?:get(?: me)?|order|make|give me|write) )?(?:a |an |the )?(?:current |short )?" +
    asset + " market brief$", "i").exec(request);
  const withExplanation = new RegExp("^(?:(?:get(?: me)?|show(?: me)?|give me) )?(?:the )?(?:current |latest )?" +
    asset + " (?:spot )?price(?: in (?:usd|dollars))? (?:and explain how to read it|with a short explanation)$", "i").exec(request);
  const name = brief?.[1] ?? withExplanation?.[1];
  const assetName = name && marketAssets.find(({ matches }) => matches.test(name))?.asset;
  return assetName ? `${assetName}-USD` as const : null;
}
