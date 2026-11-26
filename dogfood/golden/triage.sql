-- triage: What is open and not in the plan?
-- rung 3, answers
-- plan 16149f7587a70b35b04ed4a939316f87
SELECT _chdf_1.`number` AS `number`, _chdf_1.`title` AS `title`, _chdf_1.`kind` AS `kind` FROM (SELECT _chdf_0.`number` AS `number`, _chdf_0.`title` AS `title`, _chdf_0.`kind` AS `kind` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`state` = {_chdf_p0:Enum8('open' = 1, 'closed' = 2)}) AND (_chdf_0.`milestone` = {_chdf_p1:String})) AS _chdf_1 ORDER BY _chdf_1.`number` ASC NULLS LAST
-- _chdf_p0 Enum8('open' = 1, 'closed' = 2) = "open"
-- _chdf_p1 String = ""
-- on the fixture:
--   number	title	kind
--   9	No verb for the time between two instants	friction
