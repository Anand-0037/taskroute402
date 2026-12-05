/** Plain-text work that the short-answer supplier can do from the brief alone. */
export function isTextDraft(task: string) {
  const request = task.trim();
  if (!request || request.length > 1000) return false;
  // These jobs need external evidence, actions, or a deliverable beyond a short text reply.
  if (/(?:https?:\/\/|www\.|\b[\w-]+\.(?:com|org|net|io|fun|dev)\b)|\b(?:attach(?:ed|ment)?|upload(?:ed)?|pdf|spreadsheet|csv|sources?|citations?|research|search|browse|current price|latest|send|publish|post it|schedule|deploy|audio|video|images?|slides?|long.form|chapters?|pages?|paragraphs?|words?|tokens?|code|as (?:html|json))\b/i.test(request)) return false;
  const normalized = request.replace(/^(?:(?:hey|hi)[, ]+)?(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, "");
  const action = /^(?:write|draft|compose|rewrite|rephrase)\s+(?:(?:me|us)\s+)?/i.exec(normalized);
  if (!action) return false;
  const article = normalized.slice(action[0].length);
  return /^(?:(?:a|an|the|our|my|this|these|some|short|quick|brief|friendly|professional|polite|simple|catchy|one[- ]sentence|two[- ]sentence)\s+)*(?:welcome(?:\s+(?:email|message|note))?|invitation|email|message|reply|note|intro(?:duction)?|tagline|headline|blurb|thank[- ]you|greeting|sentence|poem|caption|bio)\b/i.test(article)
    && !/\b(?:and|then|also)\s+(?:please\s+)?(?:create|make|get|buy|fetch|check|find|translate|list|write|draft|do|call)\b/i.test(article);
}

/** Inline source text stays with the order. A URL by itself is never treated as a supplied passage. */
export function passageTask(task: string) {
  const request = task.trim().replace(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?/i, "");
  if (request.length > 1000) return null;
  const separator = request.search(/[:\n]/);
  const instruction = (separator < 0 ? request : request.slice(0, separator)).trim().replace(/[?.!]$/, "");
  const source = separator < 0 ? "" : request.slice(separator + 1).trim();
  const summary = /^(?:summari[sz]e|shorten|condense)(?: (?:this|the following)(?: (?:text|passage|paragraph|note))?)?(?: (?:briefly|in (?:one|two) sentences?))?$/i;
  const translation = /^translate(?: (?:this|the following)(?: (?:text|passage|sentence))?)? (?:to|into) ([\p{L}]+(?:[- ][\p{L}]+)?)$/iu.exec(instruction);
  if (!summary.test(instruction) && !translation) return null;
  if (source && (source.length > 450 || /(?:https?:\/\/|www\.|\b[\w-]+\.[a-z]{2,}\b)/i.test(source))) return null;
  const deliverable = translation ? "A short translation into " + translation[1] : "A short plain-text summary";
  return { hasSource: Boolean(source), deliverable };
}
