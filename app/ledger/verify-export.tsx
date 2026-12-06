"use client";

import { useRef, useState } from "react";
import styles from "./ledger.module.css";

const maximumFileBytes = 8 * 1024 * 1024;

type Verification = { state: "checking" | "error" | "match" | "mismatch"; message: string };

export function VerifyExport({ expectedHash }: { expectedHash: string }) {
  const generation = useRef(0);
  const [result, setResult] = useState<Verification | null>(null);

  async function verify(file: File | undefined) {
    const current = ++generation.current;
    setResult(null);
    if (!file) return;
    if (file.size < 1 || file.size > maximumFileBytes) {
      setResult({ state: "error", message: "Choose a ledger file between 1 byte and 8 MiB." });
      return;
    }
    if (!globalThis.crypto?.subtle) {
      setResult({ state: "error", message: "This browser needs a secure connection to verify the file." });
      return;
    }
    setResult({ state: "checking", message: "Checking file hash…" });
    try {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      if (generation.current !== current) return;
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      setResult(hash === expectedHash
        ? { state: "match", message: "Exact match. This file has the published SHA-256 hash." }
        : { state: "mismatch", message: "Hash mismatch. This file differs from the published ledger." });
    } catch {
      if (generation.current === current) setResult({ state: "error", message: "The file could not be read." });
    }
  }

  return (
    <div className={styles.verification}>
      <label>Verify a ledger JSON file
        <input type="file" accept=".json,application/json"
          onChange={event => { void verify(event.currentTarget.files?.[0]); }} />
      </label>
      <p className={styles.help}>The browser checks the exact file bytes locally.</p>
      <p role="status" data-result={result?.state}>{result?.message}</p>
    </div>
  );
}
