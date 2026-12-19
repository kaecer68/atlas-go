# Go-Member 品牌資源安全修復計劃 — SSOT (v1.1)

> 由 fix-planner (deepseek-v4-pro) 制定, plan-reviewer-k3 (kimi-k3) 審查 OKAY。
> v1.1 已併入 k3 的 2 個修正點 + 3 個執行注意事項。

## 範圍
修 code-reviewer 審出的 H1-H5 + M1-M7 (共 12 項)。觸及 repo: /Users/kaecer/workspace/go-member/

## 總覽
- 13 檔 (6 src + 5 public HTML + 1 admin HTML + 1 test), 新增 src/utils/uploads.ts
- ~110 code lines + ~110 test lines
- 順序 (bottom-up): uploads.ts + Errors.notFound → H1 → H2+M1 → H3 → H4 → H5+M5 → M7 → M3+M4+M6+M2(docs)

---

## 基礎: src/utils/uploads.ts (新) + src/utils/errors.ts

### uploads.ts
匯出統一函式, 消除 3 處重複 dir 解析 (app.ts:142, admin-logos.ts:32, seed.ts:137):
```ts
import { resolve, sep } from "path";

export const PUBLIC_LOGO_URL_PREFIX = "/public/uploads/logos";

export function resolveLogoUploadDir(): string {
  return process.env.LOGO_UPLOAD_DIR
    ? resolve(process.env.LOGO_UPLOAD_DIR)
    : resolve(process.cwd(), "uploads", "logos");
}

// path guard: 必須等於或位於 uploads dir 之下 (含 sep 分隔符, 防 sibling bypass)
export function isInsideLogosDir(filePath: string): boolean {
  const resolved = resolve(filePath);
  const dir = resolveLogoUploadDir();
  return resolved === dir || resolved.startsWith(dir + sep);
}
```

### errors.ts
新增 notFound factory:
```ts
notFound: (message: string, field?: string) => new AppError(404, "NOT_FOUND", message, field),
```
(先確認 AppError constructor 簽名, 對齊既有 Errors 寫法)

---

## H1 [src/app.ts:142-153] static root 用 parent dir 洩漏
- 現況: root=path.dirname(logoUploadDir) + prefix=/public/uploads/ → 暴露 uploads/ 整個目錄
- 修法: 
  ```ts
  const logoUploadDir = resolveLogoUploadDir();
  fs.mkdirSync(logoUploadDir, { recursive: true });   // ⚠ mkdir 目標 = logoUploadDir, 不是 parent (k3 #2)
  await app.register(fastifyStatic, {
    root: logoUploadDir,
    prefix: "/public/uploads/logos/",   // 注意結尾斜線 + 精確 prefix
    decorateReply: false,
  });
  ```
- 清掉 L139-141 過時註解
- 影響: 唯一消費者 = admin-logos.test.ts "靜態取得"; 21 測試 import buildApp 只動第一個 /public/ 註冊
- 驗證: admin-logos.test.ts 綠; 可加測試: uploads/ 根放非 logos 檔 → GET /public/uploads/<name> 404

## H2 [admin-logos.ts:25-29, 136-142] SVG 上傳 XSS
- 修法: ALLOWED_MIME 移除 image/svg+xml (只留 png/jpg)
- 同步改: route 400 訊息 "僅支援 png / jpg", 註解 (L19/115), admin/index.html L1314 文案 + L1323 accept=".png,.jpg,.jpeg,image/png,image/jpeg" + L1950 typeMap 移除 SVG
- 驗證: 新測試 uploadLogo({filename:"evil.svg", contentType:"image/svg+xml"}) → 400

## H3 [admin-logos.ts:79-83] preservePath:true
- 修法: preservePath: false (busboy 會 basename filename; .. 變成空字串)
- 保留 handler 的 .. / / / \ 檢查當 defense-in-depth
- ⚠ 測試重寫: 原 "檔名含 ../ → 400" (test:216) 改為預期 200 + slug=passwd + publicUrl 無 .. + 檔案寫在 UPLOADS_DIR 內
- ⚠ (k3 注意 #2): "passwd" 上傳的檔案要推入 uploadedFiles 追蹤, 否則 afterAll 清不掉 → 重跑撞 slug unique

## H4 [admin-logos.ts:192-212, 248-254] activate/upload 並發 race
- 修法: pg_advisory_xact_lock, transaction 內第一條 statement:
  ```ts
  const BRAND_ACTIVE_LOCK = { classid: 6001, objid: 1 };
  async function lockActiveSlot(tx: Tx): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(${BRAND_ACTIVE_LOCK.classid}, ${BRAND_ACTIVE_LOCK.objid})`);
  }
  ```
  - POST /logos (isActive=true branch): tx 內先 lock → deactivateAllActive → insert
  - POST /logos/:id/activate: tx 內先 lock → deactivateAllActive → set active
- ⚠ (k3 注意 #1): 兩處都要加, 只加一邊 = 沒序列化; lock 必須是 transaction 第一條
- sql 已 import
- 驗證: 新測試 Promise.all 兩個並發 activate (或兩個 isActive:true upload) → 都 200 + 恰好一筆 active

## H5 [admin-logos.ts:218-234] DELETE 不刪檔
- ⚠ (k3 修正 #1): 二選一, 採 (b) 保留軟刪除 + unlink + /activate 加 fs.stat 檢查
  - DELETE: select {id, filePath} → 不存在 throw Errors.notFound → soft-update isActive=false → isInsideLogosDir(filePath) 才 unlink (fs.promises, catch ENOENT)
  - /activate: 加 fs.stat(filePath) 檢查, 檔案不存在 → 400/409 (避免 dangling URL 被 re-activate)
- isInsideLogosDir 用 resolved.startsWith(UPLOADS_DIR + path.sep) (k3 #1)
- 驗證: 新測試 upload → DELETE → existsSync(file)===false; filePath 指向 /tmp 的 row → DELETE 不 unlink 外部檔

## M1 [admin-logos.ts:164-167] MIME 只信 client
- 修法: magic bytes 偵測 (size check 之後, 寫入之前):
  ```ts
  function detectMime(buffer: Buffer): "png" | "jpg" | null {
    if (buffer.length >= 8 && buffer[0]===0x89 && buffer[1]===0x50 && buffer[2]===0x4e && buffer[3]===0x47 &&
        buffer[4]===0x0d && buffer[5]===0x0a && buffer[6]===0x1a && buffer[7]===0x0a) return "png";
    if (buffer.length >= 3 && buffer[0]===0xff && buffer[1]===0xd8 && buffer[2]===0xff) return "jpg";
    return null;
  }
  const detected = detectMime(buffer);
  if (!detected || detected !== ext) throw Errors.validation("檔案內容與宣告型別不符", "file");
  ```
- ⚠ 順序: streaming size check (413) 必須在 magic 之前, 否則 big.png 變 400
- 驗證: png-mime+bad-content → 400; jpeg-mime+png-content → 400; TINY_PNG 仍 200

## M2 [admin-logos.ts:111-116, admin/index.html:2004] 欄位順序 contract
- 不解 parts() hang (root cause 未定, library 層問題, 維持 request.file())
- 修法: 文件化 — route JSDoc + admin UI comment 明訂 "name/slug/isActive MUST be before file; filePart.fields 只含 file 前已解析欄位"
- 驗證: 無自動測試 (docs only)

## M3 [4 public HTML stray </script>]
- 刪除各檔多餘的 </script> 行: login.html:232, dashboard.html:1047, apply-success.html:110, checkout.html:527 (apply.html 無)

## M4 [5 public HTML img.src 未驗同源]
- 修法: 5 檔 (login.html:227, dashboard.html:1042, apply-success.html:105, checkout.html:522, apply.html:243):
  ```js
  if (data && data.url && /^\/public\/uploads\/logos\/[A-Za-z0-9._-]+$/.test(data.url)) {
    img.src = data.url;
  } else {
    img.src = FALLBACK;
  }
  ```

## M5 [brand.ts:12-26] 不檢查檔案存在
- 修法: fs.promises.stat + isInsideLogosDir guard + Errors.notFound; Cache-Control 只在 200 時設
- catch ENOENT → notFound (不變 500)
- 驗證: 新測試 upload active → unlinkSync(file) → GET /api/v1/brand/active-logo → 404

## M6 [admin/index.html:1331, 2006, 2035] logoSlogInput typo
- 3 處改名: id (1331) + getElementById (2006, 2035) → logoSlugInput

## M7 [admin-logos.ts:225-227, 244-246] 404 繞過 error handler
- 修法: throw Errors.notFound("找不到此 Logo") 取代 reply.code(404) inline body; 移除 reply param (若不再用)
- 影響: 404 body code 從 LOGO_NOT_FOUND 變 NOT_FOUND; 既有測試只斷 statusCode 不受影響
- 驗證: 擴充 404 測試斷 body.error.code === "NOT_FOUND"

---

## 測試計劃 (admin-logos.test.ts 擴充)
- H1: 既有 "靜態取得" 綠 + 可加非 logos 檔 404 測試
- H2: svg → 400
- H3: 重寫 traversal 測試 → 200 + slug=passwd + 無 .. + 檔案在 UPLOADS_DIR + 推入 uploadedFiles
- H4: Promise.all 並發 activate → 都 200 + 恰好一筆 active
- H5: DELETE unlink 檔; 外部路徑不 unlink
- M1: png-mime+bad → 400; jpeg-mime+png-content → 400
- M5: 檔案刪除後 active-logo → 404
- M7: 404 斷 error.code === "NOT_FOUND"
- M3/M4/M6: 無自動測試 (HTML/JS), 可選 grep 測試

## 驗收
```bash
cd /Users/kaecer/workspace/go-member
npm run typecheck   # 0 errors
npm run test:run    # 全綠 (245 + 新增)
```

## 執行注意事項 (k3 給實作 worker)
1. H4 lock 必須是 tx 第一條 statement, POST /logos (isActive branch) 與 /activate 兩處都要加
2. H3 重寫測試後 "passwd" 檔推入 uploadedFiles 追蹤
3. H5/M5 的 unlink/fs.stat 用 fs.promises 並 catch ENOENT
4. M2 文件化契約寫在 route JSDoc + admin UI comment

## 風險
- H4 (medium): advisory lock DB-specific, 但合法 overload; 無 lock ordering → 無 deadlock
- H3 (medium-low): busboy basename 行為已驗證 (preservePath:false → basename); 測試同 commit 改
- M1 (low-medium): size → magic 順序
- H5 (medium): 採方案 (b) 保留軟刪除 + activate 加 fs.stat
