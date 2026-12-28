export const PRIVATE_DIR_MODE: number;
export const PRIVATE_FILE_MODE: number;
export function bridgeStateRoot(): string;
export function ensurePrivateDir(dir: string): boolean;
export function writePrivate(file: string, data: string | NodeJS.ArrayBufferView, encoding?: BufferEncoding): void;
export function appendPrivate(file: string, data: string | Uint8Array, encoding?: BufferEncoding): void;
export function makeFilePrivate(file: string): void;
