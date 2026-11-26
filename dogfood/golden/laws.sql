-- laws: How many laws are checked at their recorded evidence?
-- rung 3, answers
SELECT _chdf_1.`due` AS `due`, _chdf_1.`checked` AS `checked`, _chdf_1.`laws` AS `laws` FROM (SELECT _chdf_0.`due` AS `due`, countIf(_chdf_0.`checked`) AS `checked`, count() AS `laws` FROM `chdf`.`laws` AS _chdf_0 GROUP BY _chdf_0.`due`) AS _chdf_1 ORDER BY _chdf_1.`due` ASC NULLS LAST
-- on the fixture:
--   due	checked	laws
--   M1A	3	5
--   M2	0	1
