-- owed: Which package builds each member of the contracts that is not built yet, and has an issue that is closed left any behind?
-- rung 3, answers
-- plan db03fbf5f82b41d1e6ebc10efdef791f
SELECT _chdf_0.`package` AS `package`, _chdf_0.`issue` AS `issue`, _chdf_0.`issue_state` AS `issue_state`, count() AS `members` FROM `chdf`.`members` AS _chdf_0 WHERE (NOT _chdf_0.`built`) GROUP BY _chdf_0.`package`, _chdf_0.`issue`, _chdf_0.`issue_state` ORDER BY _chdf_0.`issue` ASC NULLS LAST
-- on the fixture:
--   package	issue	issue_state	members
--   B3	2	closed	1
--   A6	8	open	2
--   E4	19	open	1
--   M5	99	unknown	1
