-- doing: What is in flight, who holds it, and has the claim gone stale?
-- rung 3, answers
-- plan 2f2bd8299e7ff1e152d22db2de9133ac
SELECT _chdf_2.`number` AS `number`, _chdf_2.`title` AS `title`, _chdf_2.`milestone` AS `milestone`, _chdf_2.`assignee` AS `assignee`, _chdf_2.`pull` AS `pull`, _chdf_2.`stale` AS `stale` FROM (SELECT _chdf_1.`number` AS `number`, _chdf_1.`title` AS `title`, _chdf_1.`milestone` AS `milestone`, _chdf_1.`assignee` AS `assignee`, _chdf_1.`pull` AS `pull`, _chdf_1.`stale` AS `stale` FROM (SELECT _chdf_0.`number` AS `number`, _chdf_0.`title` AS `title`, _chdf_0.`state` AS `state`, _chdf_0.`kind` AS `kind`, _chdf_0.`milestone` AS `milestone`, _chdf_0.`status` AS `status`, _chdf_0.`blocked_by` AS `blocked_by`, _chdf_0.`assignee` AS `assignee`, _chdf_0.`pull` AS `pull`, _chdf_0.`owner` AS `owner`, _chdf_0.`created_at` AS `created_at`, _chdf_0.`active_at` AS `active_at`, _chdf_0.`closed_at` AS `closed_at`, (_chdf_0.`active_at` < {_chdf_p1:DateTime('UTC')}) AS `stale` FROM `chdf`.`issues` AS _chdf_0 WHERE (_chdf_0.`status` = {_chdf_p0:Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4, 'dropped' = 5)})) AS _chdf_1) AS _chdf_2 ORDER BY _chdf_2.`number` ASC NULLS LAST
-- _chdf_p0 Enum8('ready' = 1, 'doing' = 2, 'blocked' = 3, 'done' = 4, 'dropped' = 5) = "doing"
-- _chdf_p1 DateTime('UTC') = "1795348800"
-- on the fixture:
--   number	title	milestone	assignee	pull	stale
--   3	E1: Namespaces and completion	M0	ada	14	0
--   17	E3: The type table	M0	grace	\N	1
