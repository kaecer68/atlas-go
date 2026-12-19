import { runExpiryDowngrade } from "./services/expiry.service";
import { runExpiryReminder } from "./services/expiry-reminder.service";

// ─────────────────────────────────────────────────────────────
// 到期降級 + 到期前提醒排程(每日)
// 用簡單 setInterval(無 node-cron 依賴):
//   - 啟動時先跑一次(清掉已過期的 + 寄 3 天內到期提醒)
//   - 之後每 6 小時檢查一次(容錯:錯過每日點也能補)
// 若要精確每日定點,可換 node-cron:
//   cron.schedule("0 3 * * *", scan) // 每天 03:00
// ─────────────────────────────────────────────────────────────
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 小時

function scan() {
  runExpiryDowngrade().catch((err) => {
    console.error("[expiry-cron] downgrade scan failed:", err);
  });

  runExpiryReminder().catch((err) => {
    console.error("[expiry-cron] reminder scan failed:", err);
  });
}

export function startExpiryCron() {
  // 啟動時立即掃描
  scan();

  // 定期掃描
  const timer = setInterval(scan, CHECK_INTERVAL_MS);

  // 不阻止 process 退出(unref)
  timer.unref?.();
  console.log(`[expiry-cron] started (check every ${CHECK_INTERVAL_MS / 3600000}h)`);
}
