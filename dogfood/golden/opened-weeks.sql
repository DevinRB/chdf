-- opened-weeks: How many issues were opened in each week, by the Monday it begins on?
-- rung 3, answers
-- plan eaff37f58386c539820d50a6b6153810
SELECT toMonday(_chdf_0.`created_at`) AS `week`, count() AS `opened` FROM `chdf`.`issues` AS _chdf_0 GROUP BY toMonday(_chdf_0.`created_at`) ORDER BY toMonday(_chdf_0.`created_at`) ASC NULLS LAST
-- on the fixture:
--   week	opened
--   2026-11-09	2
--   2026-11-16	15
