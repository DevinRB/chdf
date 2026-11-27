-- open-either: How much is open of one kind of work or in one milestone, whichever is named, or in all?
-- rung 3, answers
-- plan 2fa881b3ac16d50611ec5a25952dfb1f
SELECT count() AS `open` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'closed' = 2)}) AND (({_chdf_set_kind:UInt8} = 0 AND {_chdf_set_milestone:UInt8} = 0) OR (({_chdf_set_kind:UInt8} = 1 AND (_chdf_0.`kind` = {kind:String})) OR ({_chdf_set_milestone:UInt8} = 1 AND (_chdf_0.`milestone` = {milestone:String}))))
-- _chdf_p0 Enum8('open' = 1, 'closed' = 2) = "open"
-- on the fixture:
--   open
--   11
