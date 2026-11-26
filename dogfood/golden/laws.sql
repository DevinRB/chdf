-- laws: How many rows of LAWS.md are checked at their recorded evidence, by the milestone that needs them?
-- rung 3, answers
-- plan dc9b60bd7179f7c1ec6d8e64c0b15894
SELECT _chdf_1.`due` AS `due`, _chdf_1.`checked` AS `checked`, _chdf_1.`rows` AS `rows` FROM (SELECT _chdf_0.`due` AS `due`, countIf(_chdf_0.`checked`) AS `checked`, count() AS `rows` FROM `chdf`.`laws` AS _chdf_0 GROUP BY _chdf_0.`due`) AS _chdf_1 ORDER BY _chdf_1.`due` ASC NULLS LAST
-- on the fixture:
--   due	checked	rows
--   M1A	3	5
--   M1C	0	1
--   M2	0	1
