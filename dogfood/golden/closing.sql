-- closing: Which open pull requests say which issue they close, and where does that issue stand?
-- rung 3, answers
-- plan 06cf2c34893e5935b7798fa056267239
SELECT _chdf_2.`_chdf_l0` AS `pull`, _chdf_2.`_chdf_l1` AS `title`, _chdf_2.`_chdf_l2` AS `number`, if(_chdf_3.`_chdf_seen` = 1, _chdf_3.`_chdf_r1`, NULL) AS `closes_title`, if(_chdf_3.`_chdf_seen` = 1, _chdf_3.`_chdf_r2`, NULL) AS `status`, if(_chdf_3.`_chdf_seen` = 1, _chdf_3.`_chdf_r3`, NULL) AS `milestone` FROM (SELECT _chdf_0.`number` AS `_chdf_l0`, _chdf_0.`title` AS `_chdf_l1`, _chdf_0.`closes` AS `_chdf_l2` FROM `chdf`.`pulls` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'merged' = 2, 'closed' = 3)}) AND (NOT (_chdf_0.`closes` IS NULL))) AS _chdf_2 ALL LEFT JOIN (SELECT _chdf_1.`number` AS `_chdf_r0`, _chdf_1.`title` AS `_chdf_r1`, _chdf_1.`status` AS `_chdf_r2`, _chdf_1.`milestone` AS `_chdf_r3`, toUInt8(1) AS `_chdf_seen` FROM `chdf`.`issues` AS _chdf_1) AS _chdf_3 ON (_chdf_2.`_chdf_l2` = _chdf_3.`_chdf_r0`) ORDER BY _chdf_2.`_chdf_l0` ASC NULLS LAST
-- _chdf_p0 Enum8('open' = 1, 'merged' = 2, 'closed' = 3) = "open"
-- on the fixture:
--   pull	title	number	closes_title	status	milestone
--   14	E1: namespaces	3	E1: Namespaces and completion	doing	M0
--   23	E2: codecs	4	E2: Codecs	ready	M0
