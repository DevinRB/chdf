-- friction: How much friction has dogfooding found, and how much is fixed?
-- rung 3, answers
SELECT count() AS `found`, countIf((_chdf_0.`status` = {_chdf_p1:Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4, 'dropped' = 5)})) AS `fixed`, countIf((_chdf_0.`status` = {_chdf_p2:Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4, 'dropped' = 5)})) AS `dropped`, countIf((_chdf_0.`state` = {_chdf_p3:Enum8('open' = 1, 'closed' = 2)})) AS `open` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`kind` = {_chdf_p0:String})
-- _chdf_p0 String = "friction"
-- _chdf_p1 Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4, 'dropped' = 5) = "done"
-- _chdf_p2 Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4, 'dropped' = 5) = "dropped"
-- _chdf_p3 Enum8('open' = 1, 'closed' = 2) = "open"
-- on the fixture:
--   found	fixed	dropped	open
--   3	1	1	1
