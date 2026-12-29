-- ============================================================
-- 合成範例 seed（不包含任何真實學校、教師或學生資料）
-- 執行方式（在 worker 目錄）：
--   npx wrangler d1 execute pcmstimetable --local  --file=./seed/example.sql
--   npx wrangler d1 execute pcmstimetable --remote --file=./seed/example.sql
-- ============================================================

BEGIN TRANSACTION;

DELETE FROM class_timetables WHERE class_name = '示例班';

INSERT INTO class_timetables
    (class_name, day_of_week, period, subject, teacher, room, start_time, end_time, note)
VALUES
    ('示例班', 1, 1, '語文', '教師01', '101', '08:00', '08:45', '範例課程'),
    ('示例班', 1, 2, '數學', '教師02', '101', '08:55', '09:40', NULL),
    ('示例班', 2, 1, '英文', '教師03', '101', '08:00', '08:45', NULL),
    ('示例班', 3, 1, '科學', '教師04', '實驗室', '08:00', '08:45', NULL);

DELETE FROM global_events
WHERE id = 'example-event-1';

INSERT INTO global_events
    (id, type, title, date, end_date, target_class, created_by)
VALUES
    ('example-event-1', 'event', '範例活動', '2026-09-01', NULL, '示例班', 'seed');

COMMIT;
