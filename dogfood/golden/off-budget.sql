-- off-budget: Which runs were furthest from a one-minute run, either way?
-- rung 3, answers
-- plan e59fd77fe1821b96526d823ca60b9c8a
SELECT _chdf_0.`id` AS `id`, _chdf_0.`workflow` AS `workflow`, abs((_chdf_0.`duration_s` - {_chdf_p0:UInt32})) AS `off_s` FROM `chdf`.`runs` AS _chdf_0 ORDER BY abs((_chdf_0.`duration_s` - {_chdf_p0:UInt32})) DESC NULLS LAST, _chdf_0.`id` ASC NULLS LAST LIMIT 3
-- _chdf_p0 UInt32 = "60"
-- on the fixture:
--   id	workflow	off_s
--   105	dogfood	30
--   106	dogfood	26
--   101	ci	12
