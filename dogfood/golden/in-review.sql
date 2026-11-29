-- in-review: Which issues in a milestone have an open pull request that says it closes them?
-- rung 3, answers
-- plan a9bd1169fb0a82a6d2b95d4dd31156e8
SELECT _chdf_2.`_chdf_l2` AS `milestone`, _chdf_2.`_chdf_l0` AS `number`, _chdf_2.`_chdf_l1` AS `title`, _chdf_3.`_chdf_r1` AS `pull` FROM (SELECT _chdf_0.`number` AS `_chdf_l0`, _chdf_0.`title` AS `_chdf_l1`, _chdf_0.`milestone` AS `_chdf_l2` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`milestone` != {_chdf_p0:String})) AS _chdf_2 ALL INNER JOIN (SELECT _chdf_1.`closes` AS `_chdf_r0`, _chdf_1.`number` AS `_chdf_r1`, _chdf_1.`state` AS `_chdf_r2` FROM `chdf`.`pulls` AS _chdf_1 WHERE (_chdf_1.`state` = {_chdf_p1:Enum8('open' = 1, 'merged' = 2, 'closed' = 3)})) AS _chdf_3 ON (_chdf_2.`_chdf_l0` = _chdf_3.`_chdf_r0`) ORDER BY _chdf_2.`_chdf_l2` ASC NULLS LAST, _chdf_2.`_chdf_l0` ASC NULLS LAST, _chdf_3.`_chdf_r1` ASC NULLS LAST
-- _chdf_p0 String = ""
-- _chdf_p1 Enum8('open' = 1, 'merged' = 2, 'closed' = 3) = "open"
-- on the fixture:
--   milestone	number	title	pull
--   M0	3	E1: Namespaces and completion	14
--   M0	4	E2: Codecs	23
