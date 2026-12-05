export function walletPairingLinks(uri: string) {
  if (!/^wc:[a-f0-9]{64}@2\?/.test(uri)) return null;
  const pairing = encodeURIComponent(uri);
  return {
    hashpack: "hashpack://wc?uri=" + pairing,
    kabila: "kabila-wallet://wc?uri=" + pairing,
  };
}

export function isMobileWalletBrowser(device: Pick<Navigator, "userAgent" | "maxTouchPoints">) {
  return /android|iphone|ipad|ipod/i.test(device.userAgent) ||
    (/macintosh/i.test(device.userAgent) && device.maxTouchPoints > 1);
}
