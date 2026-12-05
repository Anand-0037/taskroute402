import type { Metadata } from "next";
import { indexable, publicOrigin } from "@/lib/site";
import "@fontsource-variable/manrope";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: publicOrigin ? new URL(publicOrigin) : undefined,
  robots: indexable ? { index: true, follow: true } : { index: false, follow: false },
  icons: { icon: "/taskroute-mark.png" },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
