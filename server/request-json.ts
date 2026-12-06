const defaultMaximum = 16_384;
const defaultTimeout = 5_000;

type ReadError = { status: 400 | 408 | 413; message: string };
type ReadResult<T> = { status: 200; value: T } | ReadError;

const invalidJson: ReadError = { status: 400, message: "Send a valid JSON object." };

export async function readBoundedBody(request: Request, maximumBytes = defaultMaximum,
  timeoutMs = defaultTimeout): Promise<ReadResult<string>> {
  const sizeError: ReadError = { status: 413, message: "Request body exceeds " + maximumBytes + " bytes." };
  if (!request.body || request.bodyUsed || request.body.locked) return invalidJson;

  const reader = request.body.getReader();
  if (Number(request.headers.get("content-length")) > maximumBytes) {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
    return sizeError;
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (timedOut) return { status: 408, message: "Send the complete request and try again." };
      if (done) return { status: 200, value: text + decoder.decode() };
      bytes += value.byteLength;
      if (bytes > maximumBytes) {
        void reader.cancel().catch(() => undefined);
        return sizeError;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return invalidJson;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export async function readBoundedJson(request: Request, maximumBytes = defaultMaximum,
  timeoutMs = defaultTimeout): Promise<ReadResult<Record<string, unknown>>> {
  const result = await readBoundedBody(request, maximumBytes, timeoutMs);
  if (result.status !== 200) return result;
  try {
    const data: unknown = JSON.parse(result.value);
    return data !== null && typeof data === "object" && !Array.isArray(data)
      ? { status: 200, value: data as Record<string, unknown> }
      : invalidJson;
  } catch {
    return invalidJson;
  }
}
