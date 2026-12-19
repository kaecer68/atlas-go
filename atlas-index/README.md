# ATLAS-GO One-Pager

散戶也能用的 AI 台股觀測站宣傳頁。原為 lovable.dev clone，已重構為可維護的靜態站。

## 結構

```
index.html              頁面本體（語意化、分區註解）
styles/
  input.css             ★ CSS 唯一維護源碼（Tailwind v4：tokens / base / @utility 元件 / 光影系統）
  styles.css            編譯產物（請勿手改）— npm run build:css
assets/
  img/                  圖片（hero-lighthouse-wide.jpg 等）
  js/main.js            燈芯定位 / 光效離屏暫停 / reveal 進場 / 舞台追光
output/                 截圖與審計產物（gitignored）
```

## 常用指令

```bash
npm run build:css     # 改完 styles/input.css 後重新編譯
npm run watch:css     # 開發時自動編譯
```

## Hero 光影系統（設計說明）

**純 CSS/SVG 渲染，無影片、無圖片光效。**（曾用 Remotion 渲染 MP4，後依
taste-skill / impeccable 規範改為純 CSS；曾用漸層光羽 + clip-path，因 8-bit
色帶與硬切邊造成「割裂感」，v8/v9 重寫為 blur 高斯堆疊。）

層疊順序（底→頂）：

1. **海景圖** `hero-lighthouse-wide.jpg`（object-cover，object-position
   `calc(70% + 40px) center` — +40px 讓燈塔右移對齊龍蝦尾巴垂直線；
   ≤640px 取消位移讓燈芯留在畫面內）
2. **光效層 `.hero-light`**（`mix-blend-mode: screen` 加色疊加）：
   - `.hero-beam` 光束群 = 4 層「實心色矩形 + 漸增 blur 半徑」堆疊
     （85/55/30/15px）：近燈口窄亮、遠端寬淡，邊緣是高斯羽化；
     每層 `::before` 載 filter（blur 靜態只算一次），外層只動 opacity
   - 沿長度 `linear-gradient(in oklab)` 漸衰（燈口→遠端消散）+ parent
     mask 軟修剪；霧氣 turbulence 紋理（blur 烘焙進 SVG URI）transform
     無縫漂移；細顆粒 dither 層（feTurbulence 灰噪）打散殘餘 8-bit 色帶
   - `.hero-glow` 燈暈群 = 5 層「實心圓 + 漸增 blur」（85/48/22/10/3px）
     高斯衰減堆疊：bloom → halo → mid → core → spark 燈芯
   - 呼吸 = 4 組 keyframes × 多週期（16/12/10/8.5s…）永不重複同相
   - 探照燈慢速掃描 `beam-sweep`（±3°，24s，以燈為軸 transform-only）
   - 離開視窗時 JS 加 `.is-paused` 全部暫停（省電）
3. **漸層遮罩**（`.hero-shade-*`）：以燈芯為圓心的 radial-gradient 距離衰減
   暗化 + 左側文字紗罩 + 底部銜接

**anti-banding**：暗背景低對比漸層會被 8-bit 量化切出色帶（Mach banding）——
解法 = 光束內一層 screen 混合的細噪 dither + 全頁 fixed grain（taste-skill
規範：fixed、pointer-events none）。

燈芯在原圖 (1416, 195)（1920×768）。`assets/js/main.js` 依 object-cover 裁切
數學即時計算燈芯像素位置寫入 `--lamp-x` / `--lamp-y`，光束錨點、燈暈圓心、
遮罩圓心三者永遠對齊。手機版（≤640px）：光束增厚 scaleY(1.3)、停掃描、
霧氣減淡、主體層降透明度保文字可讀。

## 動效一覽

| 效果 | 技術 | 位置 |
|---|---|---|
| 燈塔呼吸光 + 發散光束 + 霧氣漂移 | 純 CSS（keyframes + clip-path + blur + SVG turbulence） | Hero |
| 以燈為心的漸層暗化 | CSS radial-gradient + JS 定位 | Hero |
| 舞台追光（跟隨閱讀中的 section 標題） | IntersectionObserver + rAF lerp | 全頁 |
| 滾動進場（stagger fade-up） | IntersectionObserver + CSS transition | §2 之後各區 |
| 龍蝦吉祥物浮沉 | CSS keyframes 7s | Hero |

`prefers-reduced-motion`：光效保留但全靜態、reveal 直接顯示、追光關閉。

## 設計規範參考

光影與動效的取捨依據兩份設計技能書（clone 於 /tmp 參考）：
- [taste-skill](https://github.com/leonxlnx/taste-skill) — anti-slop：只動
  transform/opacity、禁 scroll listener、效果要有意圖
- [impeccable](https://github.com/pbakaus/impeccable) — animate.md：
  非必要循環離屏必停、reduced-motion 要「更少更柔」而非全刪
