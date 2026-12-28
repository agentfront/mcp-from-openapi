/** Runs `run` with the platform and the working directory of Windows */
export async function onWindows(cwd: string, run: () => void | Promise<void>): Promise<void> {
  const own = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  const spy = jest.spyOn(process, 'cwd').mockReturnValue(cwd);
  Object.defineProperty(process, 'platform', { ...own, value: 'win32' });
  try {
    await run();
  } finally {
    Object.defineProperty(process, 'platform', own);
    spy.mockRestore();
  }
}
