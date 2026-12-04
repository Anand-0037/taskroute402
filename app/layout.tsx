import type { Metadata } from "next";
import "@fontsource-variable/manrope";
import "./globals.css";

export const metadata: Metadata = {
  title: "TaskRoute 402 · Order work from paid services",
  description: "Describe the work you need, set your budget, and check compatible x402 services on Hedera.",
  icons: { icon: "/taskroute-mark.png" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
