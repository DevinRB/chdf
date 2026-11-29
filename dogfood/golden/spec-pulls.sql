-- spec-pulls: How many merged pull requests changed the spec, by a title that begins with spec:, and how long were they open?
-- rung 3, answers
-- plan df320d0c2aeca9936d45cb1d0d2d65a6
SELECT count() AS `merged`, quantileExactInclusiveOrNull({_chdf_p2:Float64})(_chdf_0.`hours_open`) AS `median_hours` FROM `chdf`.`pulls` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'merged' = 2, 'closed' = 3)}) AND startsWith(_chdf_0.`title`, {_chdf_p1:String})
-- _chdf_p0 Enum8('open' = 1, 'merged' = 2, 'closed' = 3) = "merged"
-- _chdf_p1 String = "spec:"
-- _chdf_p2 Float64 = "0.5"
-- on the fixture:
--   merged	median_hours
--   0	\N
