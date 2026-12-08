/** Body of a test fixture request. The proxies read their own bodies. */
export async function readBody(stream: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks);
}

export function stripOrigin(origin: string): string {
  return origin.endsWith("/") ? origin.slice(0, -1) : origin;
}
