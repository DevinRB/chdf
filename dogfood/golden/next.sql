-- next: What can be picked up now?
-- rung 3, answers
SELECT _chdf_1.`number` AS `number`, _chdf_1.`title` AS `title`, _chdf_1.`kind` AS `kind`, _chdf_1.`milestone` AS `milestone` FROM (SELECT _chdf_0.`number` AS `number`, _chdf_0.`title` AS `title`, _chdf_0.`kind` AS `kind`, _chdf_0.`milestone` AS `milestone` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`status` = {_chdf_p0:Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4)}) AND (_chdf_0.`milestone` != {_chdf_p1:String}) AND (NOT _chdf_0.`owner`)) AS _chdf_1 ORDER BY _chdf_1.`milestone` ASC NULLS LAST, _chdf_1.`number` ASC NULLS LAST LIMIT 10
-- _chdf_p0 Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4) = "ready"
-- _chdf_p1 String = ""
-- on the fixture:
--   number	title	kind	milestone
--   4	E2: Codecs	experiment	M0
--   5	E7: Plan hash	experiment	M0
--   6	A1: Canonical values	package	M1A
