-- doing: What is in flight?
-- rung 3, answers
SELECT _chdf_1.`number` AS `number`, _chdf_1.`title` AS `title`, _chdf_1.`milestone` AS `milestone` FROM (SELECT _chdf_0.`number` AS `number`, _chdf_0.`title` AS `title`, _chdf_0.`milestone` AS `milestone` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`status` = {_chdf_p0:Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)})) AS _chdf_1 ORDER BY _chdf_1.`number` ASC NULLS LAST
-- _chdf_p0 Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4) = "doing"
-- on the fixture:
--   number	title	milestone
--   3	E1: Namespaces and completion	M0
