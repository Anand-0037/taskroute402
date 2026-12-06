/** A discovery offer is deliberately a new request: it never orders the requested artifact. */
export function discoveryAlternative(task: string) {
  const categories = [
    { words: /\b(?:videos?|films?|clips?|ugc)\b/i, query: "video", label: "video" },
    { words: /\b(?:images?|illustrations?|logos?|artwork)\b/i, query: "image", label: "image" },
    { words: /\b(?:transcri(?:be|ption)|speech.to.text)\b/i, query: "transcription", label: "transcription" },
    { words: /\b(?:voiceovers?|narration|text.to.speech)\b/i, query: "text to speech", label: "speech" },
    { words: /\b(?:slides?|presentations?|decks?)\b/i, query: "presentation", label: "presentation" },
    { words: /\b(?:web search|search (?:the )?(?:web|internet)|research)\b/i, query: "web search", label: "web search" },
  ];
  const match = categories.find(({ words }) => words.test(task));
  if (!match) return null;
  return { message: "TaskRoute has no approved fulfillment route for that request. You can check the supplier listings for " +
    match.label + " services.", alternatives: [{ label: "Find " + match.label + " suppliers", task: "Find x402 services for " + match.query }] };
}
