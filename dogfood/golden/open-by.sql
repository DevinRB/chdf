-- open-by: How much is open in each milestone, of one kind of work or of every kind?
-- rung 3, answers
-- plan 60eea00188e8ea582bf71729fe076b86
SELECT _chdf_1.`milestone` AS `milestone`, _chdf_1.`open` AS `open` FROM (SELECT _chdf_0.`milestone` AS `milestone`, count() AS `open` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'closed' = 2)}) AND (_chdf_0.`milestone` != {_chdf_p1:String}) AND ({_chdf_set_kind:UInt8} = 0 OR (_chdf_0.`kind` = {kind:String})) GROUP BY _chdf_0.`milestone`) AS _chdf_1 ORDER BY _chdf_1.`milestone` ASC NULLS LAST
-- _chdf_p0 Enum8('open' = 1, 'closed' = 2) = "open"
-- _chdf_p1 String = ""
-- on the fixture:
--   milestone	open
--   M0	6
--   M1A	4
