-- ci: Is CI fast and green?
-- rung 3, answers
SELECT _chdf_1.`workflow` AS `workflow`, _chdf_1.`runs` AS `runs`, _chdf_1.`failed` AS `failed`, _chdf_1.`mean_s` AS `mean_s`, _chdf_1.`p95_s` AS `p95_s`, _chdf_1.`slowest_s` AS `slowest_s` FROM (SELECT _chdf_0.`workflow` AS `workflow`, count() AS `runs`, countIf((_chdf_0.`conclusion` = {_chdf_p0:String})) AS `failed`, avgOrNull(_chdf_0.`duration_s`) AS `mean_s`, quantileExactInclusiveOrNull(reinterpret(unhex({_chdf_p1:String}), 'Float64'))(_chdf_0.`duration_s`) AS `p95_s`, maxOrNull(_chdf_0.`duration_s`) AS `slowest_s` FROM `chdf`.`runs` AS _chdf_0 GROUP BY _chdf_0.`workflow`) AS _chdf_1 ORDER BY _chdf_1.`workflow` ASC NULLS LAST
-- _chdf_p0 String = "failure"
-- _chdf_p1 Float64 = "0.95"
-- on the fixture:
--   workflow	runs	failed	mean_s	p95_s	slowest_s
--   ci	6	2	55.166666666666664	68	70
--   dependabot-updates	2	0	54	54.9	55
--   dogfood	2	0	32	33.8	34
