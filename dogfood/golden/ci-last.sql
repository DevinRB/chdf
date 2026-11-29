-- ci-last: How did the last run of each workflow end, when was it, and how long do its runs take, weighted to the recent ones?
-- rung 3, answers
-- plan 5c781f1fc4cfec020978d5df0c8d9c02
SELECT _chdf_0.`workflow` AS `workflow`, argMaxOrNull(_chdf_0.`conclusion`, tuple(_chdf_0.`created_at`, _chdf_0.`id`)) AS `conclusion`, argMaxOrNull(_chdf_0.`created_at`, tuple(_chdf_0.`created_at`, _chdf_0.`id`)) AS `at`, argMaxOrNull(_chdf_0.`duration_s`, tuple(_chdf_0.`created_at`, _chdf_0.`id`)) AS `duration_s`, arrayMap(_chdf_x -> if(empty(_chdf_x), NULL, arrayMap(_chdf_w -> arraySum(arrayMap((_chdf_y, _chdf_v) -> tupleElement(_chdf_y, 2) * _chdf_v, _chdf_x, _chdf_w)) / arraySum(_chdf_w), [arrayMap(_chdf_j -> exp2((_chdf_j - length(_chdf_x)) / {_chdf_p0:Float64}), arrayEnumerate(_chdf_x))])[1]), [arraySort(groupArray((tuple(_chdf_0.`created_at`, _chdf_0.`id`), toFloat64(_chdf_0.`duration_s`))))])[1] AS `smoothed_s`, count() AS `runs` FROM `chdf`.`runs` AS _chdf_0 GROUP BY _chdf_0.`workflow` ORDER BY _chdf_0.`workflow` ASC NULLS LAST
-- _chdf_p0 Float64 = "5"
-- on the fixture:
--   workflow	conclusion	at	duration_s	smoothed_s	runs
--   ci	success	2026-11-25 08:00:00	49	55.224142496274446	6
--   dependabot-updates	success	2026-11-24 07:00:00	53	53.930796077238476	2
--   dogfood	success	2026-11-24 06:00:00	34	32.138407845523055	2
