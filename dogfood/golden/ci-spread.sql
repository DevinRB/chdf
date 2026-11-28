-- ci-spread: How steady is each workflow's run time: the spread of its durations, and how many different durations it has had?
-- rung 3, answers
-- plan c52b27577c4a9bf0c888289b06ced475
SELECT _chdf_0.`workflow` AS `workflow`, count() AS `runs`, if(count(_chdf_0.`duration_s`) >= 2, stddevSampStable(_chdf_0.`duration_s`), NULL) AS `sd_s`, uniqExact(_chdf_0.`duration_s`) AS `durations` FROM `chdf`.`runs` AS _chdf_0 GROUP BY _chdf_0.`workflow` ORDER BY _chdf_0.`workflow` ASC NULLS LAST
-- on the fixture:
--   workflow	runs	sd_s	durations
--   ci	6	8.863783992554572	6
--   dependabot-updates	2	1.4142135623730951	2
--   dogfood	2	2.8284271247461903	2
