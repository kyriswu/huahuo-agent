import { z } from 'zod';

// Model providers fetch the original via its short-lived public OSS address.
export const signedImage = z.object({
  imageUrl: z.string().max(8192).url().refine(value => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
      && !url.hostname.includes('-internal.')
      && /^[a-z0-9][a-z0-9-]*\.oss-[a-z0-9-]+\.aliyuncs\.com$/u.test(url.hostname);
  }),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
});

export const modelContentPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().min(1) }).strict(),
  signedImage.extend({ type: z.literal('image') }).strict(),
]);
export type ModelContentPart = z.infer<typeof modelContentPart>;
