"use client";

import { useState } from "react";

export function CatalogCopy({ code }: { code: string }) {
  const [status, setStatus] = useState("");
  return (
    <>
      <button type="button" className="outline-button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(code);
          setStatus("Unsigned request copied.");
        } catch {
          setStatus("Select the command above and copy it manually.");
        }
      }}>Copy request</button>
      <span role="status"> {status}</span>
    </>
  );
}
