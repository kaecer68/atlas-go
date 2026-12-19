import { resolve, sep } from "path";

export const PUBLIC_LOGO_URL_PREFIX = "/public/uploads/logos";

/** 上傳根目錄:dev/test 預設 <cwd>/uploads/logos;production 可用 LOGO_UPLOAD_DIR 覆寫 */
export function resolveLogoUploadDir(): string {
  return process.env.LOGO_UPLOAD_DIR
    ? resolve(process.env.LOGO_UPLOAD_DIR)
    : resolve(process.cwd(), "uploads", "logos");
}

/** path guard:必須等於或位於 uploads dir 之下(含 sep 分隔符,防 sibling bypass) */
export function isInsideLogosDir(filePath: string): boolean {
  const resolved = resolve(filePath);
  const dir = resolveLogoUploadDir();
  return resolved === dir || resolved.startsWith(dir + sep);
}
