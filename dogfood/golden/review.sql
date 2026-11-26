-- review: How long does a pull request stay open?
-- rung 3, answers
SELECT count() AS `merged`, quantileExactInclusiveOrNull(reinterpret(unhex({_chdf_p1:String}), 'Float64'))(_chdf_0.`hours_open`) AS `median_hours`, maxOrNull(_chdf_0.`hours_open`) AS `slowest_hours` FROM `chdf`.`pulls` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'merged' = 2, 'closed' = 3)})
-- _chdf_p0 Enum8('open' = 1, 'merged' = 2, 'closed' = 3) = "merged"
-- _chdf_p1 Float64 = "0.5"
-- on the fixture:
--   merged	median_hours	slowest_hours
--   2	4	6
