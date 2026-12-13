import { toBase64 } from "./base64";
import { call, commands } from "./ipc";

/** Text selected in the desktop's file dialog. */
export function readDesktopText(path: string): Promise<string> {
  return call(commands.fsReadText(path));
}

/** Write UTF-8 to a path already confirmed in the desktop's save dialog. */
export function writeDesktopText(path: string, text: string): Promise<void> {
  return writeDesktopBase64(path, toBase64(new TextEncoder().encode(text)));
}

/** Write base64-encoded bytes to a path already confirmed in the desktop's save dialog. */
export async function writeDesktopBase64(path: string, data: string): Promise<void> {
  await call(commands.fsDelete(path)).catch(() => {});
  await call(commands.fsCreateFileBytes(path, data));
}
