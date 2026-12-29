/** What `run` returns while the runtime has `userAgent`, or no `navigator` */
export async function withUserAgent<T>(userAgent: string | undefined, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator') as PropertyDescriptor;
  Object.defineProperty(globalThis, 'navigator', { value: userAgent && { userAgent }, configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(globalThis, 'navigator', original);
  }
}
