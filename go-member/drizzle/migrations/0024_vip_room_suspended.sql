-- VIP 房生命週期(2026-09-22): 新增 suspended 狀態
--   語意: 暫停 —— 保留池內群組指派(續訂可原房恢復)，但房間不列為 active。
--   與 closed(釋放: 池內群組回到 available) 相對。
ALTER TYPE "public"."vip_room_status" ADD VALUE IF NOT EXISTS 'suspended';
