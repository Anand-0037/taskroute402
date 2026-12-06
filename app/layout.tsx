import type { Metadata } from "next";
import Link from "next/link";
import { indexable, publicOrigin } from "@/lib/site";
import "@fontsource-variable/manrope";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: publicOrigin ? new URL(publicOrigin) : undefined,
  robots: indexable ? { index: true, follow: true } : { index: false, follow: false },
  icons: { icon: "/taskroute-mark.png" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const seller = process.env.HEDERA_SELLER_ACCOUNT_ID;
  const sellerLink = seller && /^0\.0\.[1-9]\d*$/.test(seller)
    ? "https://hashscan.io/testnet/account/" + seller : undefined;
  return (
    <html lang="en">
      <body>
        {children}
        <footer className="site-footer">
          <div className="shell footer-inner">
            <span>TaskRoute 402</span>
            <nav aria-label="Project and payment links">
              {sellerLink && <a href={sellerLink}>Hedera testnet seller on HashScan</a>}
              <a href="/api/readiness">Checkout status</a>
              <Link href="/ledger">Financial ledger</Link>
              <a href="https://github.com/Anand-0037/taskroute402">Source code</a>
              <Link href="/#request">New request <span aria-hidden="true">↑</span></Link>
            </nav>
          </div>
        </footer>
      </body>
    </html>
  );
}
