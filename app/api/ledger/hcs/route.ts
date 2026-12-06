import { createHash } from "node:crypto";
import { hcsHash } from "@/server/hcs/schema";
import { readConfirmedHcsExport } from "@/server/hcs/store";
import { configuredHcsTopicId, readConfiguredHcsLedger } from "@/server/hcs/verifier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function json(data: object, status = 200) {
  return Response.json(data, { status, headers: responseHeaders });
}

export async function GET(request: Request) {
  const search = new URL(request.url).searchParams;
  const hash = search.get("export");
  if (hash !== null && (!hcsHash.test(hash) || search.getAll("export").length !== 1)) {
    return json({ message: "Use a 64-character lowercase SHA-256 ledger hash." }, 400);
  }
  try {
    const ledger = await readConfiguredHcsLedger(hash ?? undefined);
    if (!ledger) {
      return hash === null ? json({ kind: "unconfigured" })
        : json({ message: "Hedera ledger publication is not configured." }, 404);
    }
    if (hash === null) return json({ kind: "indexed", ...ledger });
    if (!ledger.publications.some(({ summary }) => summary.message.exportSha256 === hash)) {
      return json({ message: "This ledger hash was not found in the recent topic publications." }, 404);
    }
    const bytes = await readConfirmedHcsExport(ledger.topicId, hash);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== hash) {
      return json({ message: "The verified public export is not available from TaskRoute." }, 404);
    }
    return new Response(new Uint8Array(bytes), { headers: {
      ...responseHeaders, "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": 'attachment; filename="taskroute-ledger-' + hash.slice(0, 12) + '.json"',
      "Content-Length": String(bytes.length),
    } });
  } catch {
    return json({ kind: "unavailable", topicId: configuredHcsTopicId(), message: "The Hedera ledger could not be read. Try again shortly." }, 503);
  }
}
