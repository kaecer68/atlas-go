# atlas-go Hero 配圖 — 寫實攝影版 Prompt（v2 規則）

> **規則（你在 2026-08-16 確認）**：
> - 這是金融平台，配圖用**真實攝影圖**為主
> - 不再使用「台灣輪廓裝海水」的隱喻
> - **hero 主圖沿用 lovable 站已下載的真實攝影** `hero-lighthouse-wide.jpg`
> - 龍蝦僅作為 favicon 與 AI 助手卡的裝飾
> - Section 之間的視覺過場用 SVG icon，不用插畫
> - 除非未來明確要新圖，否則不再產新 prompt

---

## 1. Hero 主圖：已鎖定

**檔案**：`assets/img/hero-lighthouse-wide.jpg`（1920×768 真實攝影）
**來源**：lovable 站原始資產（已備份於 `lovable-original-master/`）
**視覺語言**：
- 黃昏海面上的燈塔
- 引導船隻回港的隱喻
- 信號光 → 觀測、可信任感
- 完全呼應金融平台「為散戶照亮市場」的調性

> ✅ 不再產新 prompt。**目前這張就是要的 hero 圖。**

---

## 2. 其他 section 的「真實攝影」概念（備用）

萬一未來 section 真的需要插圖，先用以下方向找/生圖：

### §2 三個理由 — 雷達 / 觀測
```
real photograph of an air traffic control radar at dusk, navy and teal
LED displays, shallow depth of field, no warm tones, professional,
not stock-photo obvious
```

### §3 特色 — 資料流
```
real photograph of fiber optic light pulses in a data center, long exposure,
cyan and teal color palette, dark background, shallow depth of field,
professional infrastructure photography
```

### §3.5 AI 助手 — 機器人
```
real photograph of a small desk lamp on a developer desk at night, with
a MacBook showing a terminal, shallow depth of field, navy ambient,
professional documentary-style, not commercial product shot
```

### §4 加入 — 即時感
```
real photograph of a trader's hand touching a high-density LCD trading
panel, navy screen glow on skin, shallow depth of field, professional
documentary photography
```

### §5 好處 — 防護
```
real photograph of tempered safety glass with a soft teal reflection,
studio lighting, dark navy background, professional product
photography aesthetic, shallow depth of field
```

---

## 3. AI 生圖 prompt 的 prompt 規則（全站統一）

如果你打算未來用 AI 生出寫實插圖，先遵守這 4 條規則：

1. **指定為攝影**：`real photograph`、`photograph by photographer X`、不要寫 `illustration`、`render`、`painting`
2. **指定景深**：`shallow depth of field`, `f/2.8`, `bokeh background`
3. **指定調色**：`deep navy and teal color palette`, `no warm tones`, `no oranges or reds`
4. **避免 stock-photo 風**：寫 `documentary photography`、`candid`、`not stock-photo obvious`

---

## 4. 不再做的事

- ❌ 不要 prompt「台灣輪廓裝半海水」
- ❌ 不要 prompt「漫畫風龍蝦在瓶外」
- ❌ 不要 prompt「金色描邊台灣形狀」
- ❌ 不要在網頁中放 CSS+SVG 內繪的台灣 fallback

---

## 5. 已備齊的圖片資產

```
assets/img/
├── hero-lighthouse-wide.jpg   ← lovable 真實攝影，當前 hero
├── openclaw-lobster.png       ← 龍蝦（favicon + ai-card 裝飾用，仍可愛風）
├── lobster.svg                ← 龍蝦 SVG（favicon 備用）
└── og-image.svg               ← OG 卡片備用
```
