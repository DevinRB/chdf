-- open-pulls: Which pull requests are open, for how long, and what does CI say?
-- rung 3, answers
-- plan 1cd21deb0f00bfbf57d0ea8eb75a6233
SELECT _chdf_1.`number` AS `number`, _chdf_1.`title` AS `title`, _chdf_1.`closes` AS `closes`, _chdf_1.`hours_open` AS `hours_open`, _chdf_1.`ci` AS `ci` FROM (SELECT _chdf_0.`number` AS `number`, _chdf_0.`title` AS `title`, _chdf_0.`closes` AS `closes`, _chdf_0.`hours_open` AS `hours_open`, _chdf_0.`ci` AS `ci` FROM `chdf`.`pulls` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'merged' = 2, 'closed' = 3)})) AS _chdf_1 ORDER BY _chdf_1.`number` ASC NULLS LAST
-- _chdf_p0 Enum8('open' = 1, 'merged' = 2, 'closed' = 3) = "open"
-- on the fixture:
--   number	title	closes	hours_open	ci
--   14	E1: namespaces	3	26	pending
--   22	docs: a typo in the README	\N	50	failing
--   23	E2: codecs	4	4	passing
