-- owner: What is waiting on the owner?
-- rung 3, answers
-- plan eec8819221334ef2274bd8ef2b49855b
SELECT _chdf_1.`number` AS `number`, _chdf_1.`title` AS `title`, _chdf_1.`status` AS `status` FROM (SELECT _chdf_0.`number` AS `number`, _chdf_0.`title` AS `title`, _chdf_0.`status` AS `status` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'closed' = 2)}) AND _chdf_0.`owner`) AS _chdf_1 ORDER BY _chdf_1.`number` ASC NULLS LAST
-- _chdf_p0 Enum8('open' = 1, 'closed' = 2) = "open"
-- on the fixture:
--   number	title	status
--   11	Choose a licence	ready
