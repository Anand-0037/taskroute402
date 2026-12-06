export const scoutbookFeed = {
  id: "crypto-opportunities",
  label: "Open crypto contests and bounties",
  page: "/capabilities/crypto-opportunities",
  description: "Get a shortlist of sourced contests and bounties with upcoming deadlines.",
  format: "Text",
  networks: ["hedera:testnet"],
  requiresPayment: true,
  exampleTask: "Find open crypto contests and bounties",
} as const;

const networkEnding = /\s+(?:on|using|for)\s+(?:hedera\s+)?(?:testnet|mainnet)[.!?]?$/i;
const request = /^(?:(?:can|could|would) you\s+|i (?:want|need) (?:you )?to\s+|please\s+)*(?:find|list|show(?: me)?|give me|get(?: me)?)\s+(?:a (?:shortlist|list) of\s+)?(?:(?:open|current|upcoming|active)\s+)?(?:crypto|web3|blockchain)\s+(?:(?:contests|challenges)\s+and\s+bounties|bounties\s+and\s+(?:contests|challenges)|opportunities)[.!?]?$/i;

export function isScoutbookTask(task: string) {
  return request.test(task.trim().replace(networkEnding, ""));
}
