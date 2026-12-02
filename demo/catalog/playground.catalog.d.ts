// Written by chdf pull: the static types of a catalog snapshot (catalogVersion 435b690903f977d8f42cd32c7b5b9066). Do not edit: pull again.

import type { ColType, TArray, TDate, TDecimal, TEnum, TInt, TStr, TTime } from "chdf";

export type Playground = {
  default: {
    /**
     * `default.github_events` · ReplicatedMergeTree · 11.2B rows
     * Sorting key: (event_type, repo_name, created_at)
     */
    github_events: {
      /** `DateTime` */
      readonly file_time: ColType<TTime, false>;
      /** `Enum8('CommitCommentEvent' = 1, 'CreateEvent' = 2, 'DeleteEvent' = 3, 'ForkEvent' = 4, 'GollumEvent' = 5, 'IssueCommentEvent' = 6, 'IssuesEvent' = 7, 'MemberEvent' = 8, 'PublicEvent' = 9, 'PullRequestEvent' = 10, 'PullRequestReviewCommentEvent' = 11, 'PushEvent' = 12, 'ReleaseEvent' = 13, 'SponsorshipEvent' = 14, 'WatchEvent' = 15, 'GistEvent' = 16, 'FollowEvent' = 17, 'DownloadEvent' = 18, 'PullRequestReviewEvent' = 19, 'ForkApplyEvent' = 20, 'Event' = 21, 'TeamAddEvent' = 22, 'DiscussionEvent' = 23)` · sorting key, primary key · closed: 'CommitCommentEvent' | 'CreateEvent' | 'DeleteEvent' | 'ForkEvent' | 'GollumEvent' | 'IssueCommentEvent' | 'IssuesEvent' | 'MemberEvent' | ... (+15 more) */
      readonly event_type: ColType<TEnum<"CommitCommentEvent" | "CreateEvent" | "DeleteEvent" | "ForkEvent" | "GollumEvent" | "IssueCommentEvent" | "IssuesEvent" | "MemberEvent" | "PublicEvent" | "PullRequestEvent" | "PullRequestReviewCommentEvent" | "PushEvent" | "ReleaseEvent" | "SponsorshipEvent" | "WatchEvent" | "GistEvent" | "FollowEvent" | "DownloadEvent" | "PullRequestReviewEvent" | "ForkApplyEvent" | "Event" | "TeamAddEvent" | "DiscussionEvent">, false>;
      /** `LowCardinality(String)` */
      readonly actor_login: ColType<TStr, false>;
      /** `LowCardinality(String)` · sorting key, primary key */
      readonly repo_name: ColType<TStr, false>;
      /** `DateTime` · sorting key, primary key */
      readonly created_at: ColType<TTime, false>;
      /** `DateTime` */
      readonly updated_at: ColType<TTime, false>;
      /** `Enum8('none' = 0, 'created' = 1, 'added' = 2, 'edited' = 3, 'deleted' = 4, 'opened' = 5, 'closed' = 6, 'reopened' = 7, 'assigned' = 8, 'unassigned' = 9, 'labeled' = 10, 'unlabeled' = 11, 'review_requested' = 12, 'review_request_removed' = 13, 'synchronize' = 14, 'started' = 15, 'published' = 16, 'update' = 17, 'create' = 18, 'fork' = 19, 'merged' = 20, 'forked' = 21, 'updated' = 22, 'dismissed' = 23)` · closed: 'none' | 'created' | 'added' | 'edited' | 'deleted' | 'opened' | 'closed' | 'reopened' | ... (+16 more) */
      readonly action: ColType<TEnum<"none" | "created" | "added" | "edited" | "deleted" | "opened" | "closed" | "reopened" | "assigned" | "unassigned" | "labeled" | "unlabeled" | "review_requested" | "review_request_removed" | "synchronize" | "started" | "published" | "update" | "create" | "fork" | "merged" | "forked" | "updated" | "dismissed">, false>;
      /** `UInt64` */
      readonly comment_id: ColType<TInt<64, false>, false>;
      /** `String` */
      readonly body: ColType<TStr, false>;
      /** `String` */
      readonly path: ColType<TStr, false>;
      /** `Int32` */
      readonly position: ColType<TInt<32, true>, false>;
      /** `Int32` */
      readonly line: ColType<TInt<32, true>, false>;
      /** `LowCardinality(String)` */
      readonly ref: ColType<TStr, false>;
      /** `Enum8('none' = 0, 'branch' = 1, 'tag' = 2, 'repository' = 3, 'unknown' = 4)` · closed: 'none' | 'branch' | 'tag' | 'repository' | 'unknown' */
      readonly ref_type: ColType<TEnum<"none" | "branch" | "tag" | "repository" | "unknown">, false>;
      /** `LowCardinality(String)` */
      readonly creator_user_login: ColType<TStr, false>;
      /** `UInt32` */
      readonly number: ColType<TInt<32, false>, false>;
      /** `String` */
      readonly title: ColType<TStr, false>;
      /** `Array(LowCardinality(String))` */
      readonly labels: ColType<TArray<TStr, false>, false>;
      /** `Enum8('none' = 0, 'open' = 1, 'closed' = 2)` · closed: 'none' | 'open' | 'closed' */
      readonly state: ColType<TEnum<"none" | "open" | "closed">, false>;
      /** `UInt8` */
      readonly locked: ColType<TInt<8, false>, false>;
      /** `LowCardinality(String)` */
      readonly assignee: ColType<TStr, false>;
      /** `Array(LowCardinality(String))` */
      readonly assignees: ColType<TArray<TStr, false>, false>;
      /** `UInt32` */
      readonly comments: ColType<TInt<32, false>, false>;
      /** `Enum8('NONE' = 0, 'CONTRIBUTOR' = 1, 'OWNER' = 2, 'COLLABORATOR' = 3, 'MEMBER' = 4, 'MANNEQUIN' = 5)` · closed: 'NONE' | 'CONTRIBUTOR' | 'OWNER' | 'COLLABORATOR' | 'MEMBER' | 'MANNEQUIN' */
      readonly author_association: ColType<TEnum<"NONE" | "CONTRIBUTOR" | "OWNER" | "COLLABORATOR" | "MEMBER" | "MANNEQUIN">, false>;
      /** `DateTime` */
      readonly closed_at: ColType<TTime, false>;
      /** `DateTime` */
      readonly merged_at: ColType<TTime, false>;
      /** `String` */
      readonly merge_commit_sha: ColType<TStr, false>;
      /** `Array(LowCardinality(String))` */
      readonly requested_reviewers: ColType<TArray<TStr, false>, false>;
      /** `Array(LowCardinality(String))` */
      readonly requested_teams: ColType<TArray<TStr, false>, false>;
      /** `LowCardinality(String)` */
      readonly head_ref: ColType<TStr, false>;
      /** `String` */
      readonly head_sha: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly base_ref: ColType<TStr, false>;
      /** `String` */
      readonly base_sha: ColType<TStr, false>;
      /** `UInt8` */
      readonly merged: ColType<TInt<8, false>, false>;
      /** `UInt8` */
      readonly mergeable: ColType<TInt<8, false>, false>;
      /** `UInt8` */
      readonly rebaseable: ColType<TInt<8, false>, false>;
      /** `Enum8('unknown' = 0, 'dirty' = 1, 'clean' = 2, 'unstable' = 3, 'draft' = 4, 'blocked' = 5)` · closed: 'unknown' | 'dirty' | 'clean' | 'unstable' | 'draft' | 'blocked' */
      readonly mergeable_state: ColType<TEnum<"unknown" | "dirty" | "clean" | "unstable" | "draft" | "blocked">, false>;
      /** `LowCardinality(String)` */
      readonly merged_by: ColType<TStr, false>;
      /** `UInt32` */
      readonly review_comments: ColType<TInt<32, false>, false>;
      /** `UInt8` */
      readonly maintainer_can_modify: ColType<TInt<8, false>, false>;
      /** `UInt32` */
      readonly commits: ColType<TInt<32, false>, false>;
      /** `UInt32` */
      readonly additions: ColType<TInt<32, false>, false>;
      /** `UInt32` */
      readonly deletions: ColType<TInt<32, false>, false>;
      /** `UInt32` */
      readonly changed_files: ColType<TInt<32, false>, false>;
      /** `String` */
      readonly diff_hunk: ColType<TStr, false>;
      /** `UInt32` */
      readonly original_position: ColType<TInt<32, false>, false>;
      /** `String` */
      readonly commit_id: ColType<TStr, false>;
      /** `String` */
      readonly original_commit_id: ColType<TStr, false>;
      /** `UInt32` */
      readonly push_size: ColType<TInt<32, false>, false>;
      /** `UInt32` */
      readonly push_distinct_size: ColType<TInt<32, false>, false>;
      /** `LowCardinality(String)` */
      readonly member_login: ColType<TStr, false>;
      /** `String` */
      readonly release_tag_name: ColType<TStr, false>;
      /** `String` */
      readonly release_name: ColType<TStr, false>;
      /** `Enum8('none' = 0, 'approved' = 1, 'changes_requested' = 2, 'commented' = 3, 'dismissed' = 4, 'pending' = 5)` · closed: 'none' | 'approved' | 'changes_requested' | 'commented' | 'dismissed' | 'pending' */
      readonly review_state: ColType<TEnum<"none" | "approved" | "changes_requested" | "commented" | "dismissed" | "pending">, false>;
    };
    /**
     * `default.hackernews` · ReplicatedMergeTree · 37.2M rows
     * Sorting key: (id)
     */
    hackernews: {
      /** `UInt32` · sorting key, primary key */
      readonly id: ColType<TInt<32, false>, false>;
      /** `UInt8` */
      readonly deleted: ColType<TInt<8, false>, false>;
      /** `Enum8('story' = 1, 'comment' = 2, 'poll' = 3, 'pollopt' = 4, 'job' = 5)` · closed: 'story' | 'comment' | 'poll' | 'pollopt' | 'job' */
      readonly type: ColType<TEnum<"story" | "comment" | "poll" | "pollopt" | "job">, false>;
      /** `LowCardinality(String)` */
      readonly by: ColType<TStr, false>;
      /** `DateTime` */
      readonly time: ColType<TTime, false>;
      /** `String` */
      readonly text: ColType<TStr, false>;
      /** `UInt8` */
      readonly dead: ColType<TInt<8, false>, false>;
      /** `UInt32` */
      readonly parent: ColType<TInt<32, false>, false>;
      /** `UInt32` */
      readonly poll: ColType<TInt<32, false>, false>;
      /** `Array(UInt32)` */
      readonly kids: ColType<TArray<TInt<32, false>, false>, false>;
      /** `String` */
      readonly url: ColType<TStr, false>;
      /** `Int32` */
      readonly score: ColType<TInt<32, true>, false>;
      /** `String` */
      readonly title: ColType<TStr, false>;
      /** `Array(UInt32)` */
      readonly parts: ColType<TArray<TInt<32, false>, false>, false>;
      /** `Int32` */
      readonly descendants: ColType<TInt<32, true>, false>;
    };
    /**
     * `default.hackernews_history` · ReplicatedReplacingMergeTree · 50.9M rows
     * Sorting key: (id)
     */
    hackernews_history: {
      /** `DateTime` · DEFAULT */
      readonly update_time: ColType<TTime, false>;
      /** `UInt32` · sorting key, primary key */
      readonly id: ColType<TInt<32, false>, false>;
      /** `UInt8` */
      readonly deleted: ColType<TInt<8, false>, false>;
      /** `Enum8('story' = 1, 'comment' = 2, 'poll' = 3, 'pollopt' = 4, 'job' = 5)` · closed: 'story' | 'comment' | 'poll' | 'pollopt' | 'job' */
      readonly type: ColType<TEnum<"story" | "comment" | "poll" | "pollopt" | "job">, false>;
      /** `LowCardinality(String)` */
      readonly by: ColType<TStr, false>;
      /** `DateTime` */
      readonly time: ColType<TTime, false>;
      /** `String` */
      readonly text: ColType<TStr, false>;
      /** `UInt8` */
      readonly dead: ColType<TInt<8, false>, false>;
      /** `UInt32` */
      readonly parent: ColType<TInt<32, false>, false>;
      /** `UInt32` */
      readonly poll: ColType<TInt<32, false>, false>;
      /** `Array(UInt32)` */
      readonly kids: ColType<TArray<TInt<32, false>, false>, false>;
      /** `String` */
      readonly url: ColType<TStr, false>;
      /** `Int32` */
      readonly score: ColType<TInt<32, true>, false>;
      /** `String` */
      readonly title: ColType<TStr, false>;
      /** `Array(UInt32)` */
      readonly parts: ColType<TArray<TInt<32, false>, false>, false>;
      /** `Int32` */
      readonly descendants: ColType<TInt<32, true>, false>;
    };
    /**
     * `default.stock` · ReplicatedMergeTree · 14.9M rows
     * Sorting key: (symbol, date)
     */
    stock: {
      /** `String` · sorting key, primary key */
      readonly symbol: ColType<TStr, false>;
      /** `Date` · sorting key, primary key */
      readonly date: ColType<TDate, false>;
      /** `Decimal(9, 3)` */
      readonly price: ColType<TDecimal, false>;
      /** `UInt32` */
      readonly volume: ColType<TInt<32, false>, false>;
      /** `Decimal(9, 3)` */
      readonly open: ColType<TDecimal, false>;
      /** `Decimal(9, 3)` */
      readonly low: ColType<TDecimal, false>;
      /** `Decimal(9, 3)` */
      readonly high: ColType<TDecimal, false>;
    };
    /**
     * `default.uk_price_paid` · ReplicatedMergeTree · 30.2M rows
     * Sorting key: (postcode1, postcode2, addr1, addr2)
     */
    uk_price_paid: {
      /** `UInt32` */
      readonly price: ColType<TInt<32, false>, false>;
      /** `Date` */
      readonly date: ColType<TDate, false>;
      /** `LowCardinality(String)` · sorting key, primary key */
      readonly postcode1: ColType<TStr, false>;
      /** `LowCardinality(String)` · sorting key, primary key */
      readonly postcode2: ColType<TStr, false>;
      /** `Enum8('other' = 0, 'terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4)` · closed: 'other' | 'terraced' | 'semi-detached' | 'detached' | 'flat' */
      readonly type: ColType<TEnum<"other" | "terraced" | "semi-detached" | "detached" | "flat">, false>;
      /** `UInt8` */
      readonly is_new: ColType<TInt<8, false>, false>;
      /** `Enum8('unknown' = 0, 'freehold' = 1, 'leasehold' = 2)` · closed: 'unknown' | 'freehold' | 'leasehold' */
      readonly duration: ColType<TEnum<"unknown" | "freehold" | "leasehold">, false>;
      /** `String` · sorting key, primary key */
      readonly addr1: ColType<TStr, false>;
      /** `String` · sorting key, primary key */
      readonly addr2: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly street: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly locality: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly town: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly district: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly county: ColType<TStr, false>;
    };
  };
};
