import Link from "next/link";
import { notFound } from "next/navigation";
import { capabilityGuides } from "@/lib/capabilities";
import { pageMetadata } from "@/lib/site";

type RouteProps = { params: Promise<{ id: string }> };

export const dynamicParams = false;
export function generateStaticParams() {
  return capabilityGuides.map(({ capability }) => ({ id: capability.id }));
}

async function getGuide(params: RouteProps["params"]) {
  const { id } = await params;
  return capabilityGuides.find(({ capability }) => capability.id === id) ?? notFound();
}

export async function generateMetadata({ params }: RouteProps) {
  const { capability, searchTitle, searchDescription } = await getGuide(params);
  return pageMetadata(capability.page, searchTitle, searchDescription);
}

export default async function CapabilityPage({ params }: RouteProps) {
  const { capability, title, inputs, output } = await getGuide(params);
  return (
    <main className="section shell docs-content">
      <Link className="text-link" href="/">← TaskRoute 402</Link>
      <h1>{title}</h1>
      <p>{capability.description}</p>
      <Link className="primary-button" href={"/?capability=" + capability.id + "#request"}>Request this capability</Link>

      <h2>What can I request?</h2>
      <p>{inputs} Example task: <code>{capability.exampleTask}</code>.</p>

      <h2>What does the result include?</h2>
      <p>{output}</p>

      {capability.requiresPayment ? <>
      <h2>What will I pay?</h2>
      <p>Set a maximum budget in test HBAR. A live quote gives you the fixed price and its expiry before you approve payment. With MetaMask, the wallet displays network fees separately.</p>

      <h2>What if delivery fails?</h2>
      <p>Check the original order for review or refund status. Use its saved receipt to reopen it. The order displays a refund transaction once Hedera confirms it.</p>

      <h2>Call from an agent</h2>
      <pre><code>{'npm run agent:buy -- --capability ' + capability.id + ' --max-hbar 0.05 "' + capability.exampleTask + '"'}</code></pre>
      <p><Link href="/docs#agent-client">Configure the agent client or read the full integration guide</Link></p>
      </> : <>
        <h2>What will I pay?</h2>
        <p>This lookup is free on both Hedera networks. You can run it without connecting a wallet.</p>
        <h2>Call from an agent</h2>
        <p>POST to <code>/api/quote</code> with the example task and a <code>network</code> of <code>hedera:testnet</code> or <code>hedera:mainnet</code>.</p>
      </>}
    </main>
  );
}
