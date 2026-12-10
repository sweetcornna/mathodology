/** Recognize a direct follow-up at the end of a completed assistant reply. */
export function textQuestion(text: string): string | undefined {
  let tail = ''
  let fence = ''
  for (const line of text.trimEnd().split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (fence[0] === marker[0] && marker.length >= fence.length && line.trim() === marker) fence = ''
      tail = ''
    } else if (!fence && line.trim()) {
      tail = line
    }
  }
  if (!tail || /^(?: {4}|\t)/.test(tail) || /^\s*(?:[>#|]|[-*+]\s|\d+[.)]\s)/.test(tail)) return undefined
  const plain = tail.trim().replace(/^(\*\*|__)(.+)\1$/, '$2')
  const question = plain.split(/(?<=[.!?])\s+|(?<=[。！？])\s*(?=\S)/).at(-1)?.trim()
  if (!question || question.length > 500 || !/[?？]$/.test(question)) return undefined

  const english = /^(?:which|what|where|when|how|who|whose|do|does|did|can|could|should|would|will|are|is|have|has|may|shall)\b/i
  const recipient = /\b(?:you|your|we|us|i|me|my)\b/i
  const choice = /^(?:which|what)\s+(?:contest|competition|option|format|scope|model|deadline|dataset|language)\b/i
  const chinese = /你|您|请|哪个|哪种|哪一|哪些|是否|还是|要不要|能否|可否|行吗|好吗/
  return (english.test(question) && recipient.test(question)) || choice.test(question) || chinese.test(question) ? question : undefined
}
