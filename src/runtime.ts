/** The parts of Node's `process` the library uses. A browser or a worker can lack it. */
interface HostProcess {
  cwd?: () => string;
  platform?: string;
}

const hostProcess = (): HostProcess | undefined => (globalThis as { process?: HostProcess }).process;

/** The working directory, or the root where the runtime has none */
export const currentDirectory = (): string => hostProcess()?.cwd?.() ?? '/';

/** Whether paths are those of Windows */
export const isWindows = (): boolean => hostProcess()?.platform === 'win32';

/** Whether this is Cloudflare Workers, whose `node:http` takes no `lookup` */
export const isWorkersRuntime = (): boolean =>
  (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === 'Cloudflare-Workers';

/** The bytes a text takes in UTF-8, or those of a file */
export const byteLength = (content: string | Uint8Array): number =>
  typeof content === 'string' ? new TextEncoder().encode(content).byteLength : content.byteLength;
