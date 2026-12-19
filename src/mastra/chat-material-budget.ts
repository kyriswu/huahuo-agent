import { agentModel, DEEPSEEK_DEFAULT_MODEL, OPENAI_DEFAULT_MODEL } from './model-config.ts';

// Input headroom for configured or unrecognized model windows. This is not a
// model generation setting.
const fallbackInputHeadroom = 4_096;
const deepseekFlashContextTokens = 1_000_000;
// DeepSeek's default thinking-mode completion allowance (max_tokens omitted).
const deepseekFlashReplyHeadroom = 64 * 1024;

export interface DocumentMaterial {
  label: string;
  title: string;
  text: string;
}

export function materialInputLimit(env: Record<string, string | undefined> = process.env, route = agentModel) {
  const value = Number(env.HUAHUO_CHAT_MODEL_CONTEXT_TOKENS);
  const isDeepseekFlash = route === `deepseek/${DEEPSEEK_DEFAULT_MODEL}` || route === 'deepseek/deepseek-flash';
  const providerLimit = isDeepseekFlash
    ? deepseekFlashContextTokens
    : route === `openai/${OPENAI_DEFAULT_MODEL}` ? 1_050_000 : undefined;
  const contextLimit = Number.isSafeInteger(value) && value > fallbackInputHeadroom
    ? Math.min(providerLimit ?? value, value)
    : providerLimit ?? (route === `chatgpt/openai/${OPENAI_DEFAULT_MODEL}` ? 128_000 : 32_768);
  // A smaller configured window already leaves room in the provider's actual
  // context. Do not deduct the full provider headroom again from that window.
  const inputLimit = contextLimit - fallbackInputHeadroom;
  return isDeepseekFlash
    ? Math.min(inputLimit, deepseekFlashContextTokens - deepseekFlashReplyHeadroom)
    : inputLimit;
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
  imageCount: number, inputLimit = materialInputLimit()) {
  // Byte length bounds text conservatively without assuming the provider's tokenizer.
  // Account for the already assembled prompt, tool framing, and image tokens separately.
  const overhead = Buffer.byteLength(JSON.stringify(prompt)) + 2_048 + imageCount * 8_192
    + Buffer.byteLength(JSON.stringify(documents.map(({ label, title }) => ({ label, title }))))
    + 150 * documents.length;
  let remaining = Math.max(0, inputLimit - overhead);
  const sizes = documents.map(({ text }, index) => ({ index, bytes: encodedBytes(text) })).sort((a, b) => a.bytes - b.bytes);
  const excerpts: string[] = [];
  for (const [position, document] of sizes.entries()) {
    const allotted = Math.floor(remaining / (sizes.length - position));
    const text = prefix(documents[document.index]!.text, allotted);
    excerpts[document.index] = text;
    remaining -= encodedBytes(text);
  }
  return documents.map((document, index) => ({ ...document, text: excerpts[index] ?? '' }));
}
