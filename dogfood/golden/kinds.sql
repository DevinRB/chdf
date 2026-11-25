-- kinds: What kinds of work are open?
-- rung 3, answers
SELECT _chdf_2.`value` AS `value`, _chdf_2.`count` AS `count` FROM (SELECT _chdf_1.`value` AS `value`, count() AS `count` FROM (SELECT _chdf_0.`kind` AS `value` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'closed' = 2)})) AS _chdf_1 GROUP BY _chdf_1.`value`) AS _chdf_2 ORDER BY _chdf_2.`count` DESC NULLS LAST, _chdf_2.`value` ASC NULLS LAST
-- _chdf_p0 Enum8('open' = 1, 'closed' = 2) = "open"
-- on the fixture:
--   value	count
--   experiment	3
--   package	3
--   decision	1
--   friction	1
