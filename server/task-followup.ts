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

export function explanationAlternative(task: string) {
  const question = task.trim();
  if (question.length > 1000 || !/^(?:(?:please|can you|could you)\s+)?(?:explain|describe|define|how (?:do|does)|why (?:do|does)|what(?:'s| is| are))\b/i.test(question)) return null;
  if (/[/@:;]|\b(?:today|current|now|live|latest|news|price|worth|search|research|sources?|citations?|website|account|wallet balance|my |then|send|pay|trade|buy|sell|forecast|alert|notify|deploy|build|attached)\b/i.test(question) ||
      /\b[\w-]+\.[a-z]{2,}\b/i.test(question)) return null;
  return {
    message: "Would a short AI explanation answer your question? Rhizo can give a text reply from its model. This option includes no web research.",
    alternatives: [{ label: "Get a price for a text answer", task: "Ask Rhizo: " + question }],
  };
}
