export function decodeX402Header(header: string): unknown {
  if (header.length > 32_768) throw new Error("x402 header exceeds the supported size");
  return JSON.parse(header.trimStart().startsWith("{") ? header : Buffer.from(header, "base64").toString("utf8"));
}
