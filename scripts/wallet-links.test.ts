import assert from "node:assert/strict";
import { test } from "node:test";
import { isMobileWalletBrowser, walletPairingLinks } from "../lib/wallet-links";

test("launches the selected mobile wallet with the full, encoded WalletConnect pairing URI", () => {
  const uri = "wc:" + "a".repeat(64) + "@2?relay-protocol=irn&symKey=" + "b".repeat(64);
  const links = walletPairingLinks(uri);
  assert.ok(links);
  assert.equal(new URL(links.hashpack).protocol, "hashpack:");
  assert.equal(new URL(links.kabila).protocol, "kabila-wallet:");
  assert.equal(new URL(links.hashpack).searchParams.get("uri"), uri);
  assert.equal(new URL(links.kabila).searchParams.get("uri"), uri);
  assert.equal(walletPairingLinks("https://example.com"), null);
});

test("recognizes mobile and desktop-mode iPad without offering app links on desktop", () => {
  assert.equal(isMobileWalletBrowser({ userAgent: "Windows Chrome", maxTouchPoints: 0 }), false);
  assert.equal(isMobileWalletBrowser({ userAgent: "iPhone", maxTouchPoints: 5 }), true);
  assert.equal(isMobileWalletBrowser({ userAgent: "Macintosh", maxTouchPoints: 5 }), true);
  assert.equal(isMobileWalletBrowser({ userAgent: "Macintosh", maxTouchPoints: 0 }), false);
});
