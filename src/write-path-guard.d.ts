export const PROTECTED_DIR_NAMES: string[];
export const PROTECTED_ROOT_FILES: string[];
export function unsafeWriteRelPath(rel: string, platform?: NodeJS.Platform | string): string | null;
export function projectWriteRefusal(rel: string, platform?: NodeJS.Platform | string): string | null;
export function writeExtension(name: string): string;
export function isWithin(target: string, root: string, platform?: NodeJS.Platform | string): boolean;
export function linkedWriteRefusal(input: {
  root: string;
  projectDir: string;
  savePath: string;
  platform?: NodeJS.Platform | string;
  fs?: any;
}): string | null;
