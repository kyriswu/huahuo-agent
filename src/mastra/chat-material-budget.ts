import { agentModel, DEEPSEEK_DEFAULT_MODEL, OPENAI_DEFAULT_MODEL } from './model-config.ts';

export const materialReplyTokens = 4_096;

export interface DocumentMaterial {
  label: string;
  title: string;
  text: string;
  totalChars: number;
}

export function materialContextLimit(env: Record<string, string | undefined> = process.env, route = agentModel) {
  const value = Number(env.HUAHUO_CHAT_MODEL_CONTEXT_TOKENS);
  const providerLimit = route === `deepseek/${DEEPSEEK_DEFAULT_MODEL}` || route === 'deepseek/deepseek-flash'
    ? 1_000_000
    : route === `openai/${OPENAI_DEFAULT_MODEL}` ? 1_050_000 : undefined;
  if (Number.isSafeInteger(value) && value > materialReplyTokens) return Math.min(providerLimit ?? value, value);
  if (providerLimit) return providerLimit;
  return route === `chatgpt/openai/${OPENAI_DEFAULT_MODEL}` ? 128_000 : 32_768;
}

const encodedBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

function prefix(text: string, bytes: number) {
  if (encodedBytes(text) <= bytes) return text;
  let used = 0;
  let end = 0;
  for (const character of text) {
    used += encodedBytes(character);
    if (used > bytes) break;
    end += character.length;
  }
  return text.slice(0, end);
}

export function budgetMaterials<T extends DocumentMaterial>(documents: T[], prompt: unknown,
  imageCount: number, contextLimit = materialContextLimit(), replyTokens = materialReplyTokens) {
  // Byte length bounds text conservatively without assuming the provider's tokenizer.
  // Account for the already assembled prompt, tool framing, and image tokens separately.
  const overhead = Buffer.byteLength(JSON.stringify(prompt)) + replyTokens + 2_048 + imageCount * 8_192
    + Buffer.byteLength(JSON.stringify(documents.map(({ label, title }) => ({ label, title }))))
    + 150 * documents.length;
  let remaining = Math.max(0, contextLimit - overhead);
  const sizes = documents.map(({ text }, index) => ({ index, bytes: encodedBytes(text) })).sort((a, b) => a.bytes - b.bytes);
  const excerpts: string[] = [];
  for (const [position, document] of sizes.entries()) {
    const allotted = Math.floor(remaining / (sizes.length - position));
    const text = prefix(documents[document.index]!.text, allotted);
    excerpts[document.index] = text;
    remaining -= encodedBytes(text);
  }
  return documents.map((document, index) => {
    const text = excerpts[index] ?? '';
    const usedChars = [...text].length;
    return { ...document, text, usedChars, truncated: usedChars < document.totalChars };
  });
}
