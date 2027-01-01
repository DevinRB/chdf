// Written by chdf pull: the static types of a catalog snapshot (catalogVersion 12ceeb58ff03403725f41cec7cd4ea61). Do not edit: pull again.

import type { ColType, TArray, TBool, TDate, TEnum, TFloat, TInt, TStr, TTime } from "../src/index.ts";

export type Chdf = {
  chdf: {
    /** `chdf.issues` · Memory */
    issues: {
      /** `UInt32` */
      readonly number: ColType<TInt<32, false>, false>;
      /** `String` */
      readonly title: ColType<TStr, false>;
      /** `Enum8('open' = 1, 'closed' = 2)` · closed: 'open' | 'closed' */
      readonly state: ColType<TEnum<"open" | "closed">, false>;
      /**
       * `Bool`
       * Closed as not planned or as a duplicate (state_reason in not_planned, duplicate).
       */
      readonly dropped: ColType<TBool, false>;
      /**
       * `LowCardinality(String)` · suggested: 'package' | 'experiment' | 'decision' | 'friction' | 'bug'
       * From the kind:* label.
       */
      readonly kind: ColType<TStr<"package" | "experiment" | "decision" | "friction" | "bug">, false>;
      /** `LowCardinality(String)` */
      readonly milestone: ColType<TStr, false>;
      /**
       * `LowCardinality(String)`
       * Who holds the claim: the first assignee, or empty when nobody is assigned.
       */
      readonly assignee: ColType<TStr, false>;
      /**
       * `Bool`
       * The owner label: a choice or an account only the repository owner has.
       */
      readonly owner: ColType<TBool, false>;
      /**
       * `Array(LowCardinality(String))`
       * All labels on the issue.
       */
      readonly labels: ColType<TArray<TStr, false>, false>;
      /** `DateTime('UTC')` */
      readonly created_at: ColType<TTime, false>;
      /**
       * `DateTime('UTC')`
       * Last update timestamp on the issue itself.
       */
      readonly updated_at: ColType<TTime, false>;
      /** `Nullable(DateTime('UTC'))` */
      readonly closed_at: ColType<TTime, true>;
    };
    /** `chdf.laws` · Memory */
    laws: {
      /**
       * `String`
       * What a test names: L8, or L8/wire for a later part.
       */
      readonly id: ColType<TStr, false>;
      /**
       * `String`
       * The law or rule the row belongs to: L8 for both.
       */
      readonly law: ColType<TStr, false>;
      /**
       * `LowCardinality(String)`
       * What a later part is called: wire. Empty on a law's own row.
       */
      readonly part: ColType<TStr, false>;
      /** `Enum8('law' = 1, 'rule' = 2)` · closed: 'law' | 'rule' */
      readonly kind: ColType<TEnum<"law" | "rule">, false>;
      /**
       * `LowCardinality(String)`
       * As recorded: fixture, property, or both.
       */
      readonly evidence: ColType<TStr, false>;
      /** `String` */
      readonly check: ColType<TStr, false>;
      /**
       * `Enum8('M0' = 1, 'M1A' = 2, 'M1B' = 3, 'M1C' = 4, 'M2' = 5, 'M3' = 6, 'M4' = 7, 'M5' = 8, 'M6' = 9)` · closed: 'M0' | 'M1A' | 'M1B' | 'M1C' | 'M2' | 'M3' | 'M4' | 'M5' | ... (+1 more)
       * The milestone that cannot be closed until this row is checked. An enum, so it sorts in roadmap order.
       */
      readonly due: ColType<TEnum<"M0" | "M1A" | "M1B" | "M1C" | "M2" | "M3" | "M4" | "M5" | "M6">, false>;
      /**
       * `Bool`
       * A test that names it ran and passed, at no lower an evidence level than recorded.
       */
      readonly checked: ColType<TBool, false>;
    };
    /** `chdf.members` · Memory */
    members: {
      /**
       * `String`
       * As the contracts name it: Frame.collect, or a function of the entry point.
       */
      readonly name: ColType<TStr, false>;
      /**
       * `LowCardinality(String)`
       * The group the probe counts it in: Frame verbs, Expressions, Results.
       */
      readonly area: ColType<TStr, false>;
      /**
       * `Bool`
       * A real call of it does what it is for. One that refuses by name is specified, and not built.
       */
      readonly built: ColType<TBool, false>;
      /**
       * `LowCardinality(String)`
       * For a member that is not built, what the plan calls the package that builds it: A7, W2. Empty for one that is built.
       */
      readonly package: ColType<TStr, false>;
      /**
       * `Nullable(UInt32)`
       * The issue of that package. NULL for a member that is built.
       */
      readonly issue: ColType<TInt<32, false>, true>;
      /**
       * `Nullable(Enum8('open' = 1, 'closed' = 2, 'unknown' = 3))` · closed: 'open' | 'closed' | 'unknown'
       * Whether that issue is open. A member that waits for a closed issue was left behind; unknown is an issue the export did not read.
       */
      readonly issue_state: ColType<TEnum<"open" | "closed" | "unknown">, true>;
    };
    /** `chdf.needs` · Memory */
    needs: {
      /**
       * `UInt32`
       * The issue that declares or carries the dependency.
       */
      readonly issue: ColType<TInt<32, false>, false>;
      /**
       * `Nullable(UInt32)`
       * The blocking issue number in this repository, or NULL for a cross-repository blocker.
       */
      readonly blocker_issue: ColType<TInt<32, false>, true>;
      /**
       * `String`
       * Unique key for the blocker: its number in this repository, or repository_url#number for another repository.
       */
      readonly blocker_key: ColType<TStr, false>;
      /**
       * `Bool`
       * Whether a cross-repository blocker is open according to GitHub; false for in-repository blockers.
       */
      readonly external_open: ColType<TBool, false>;
    };
    /** `chdf.pulls` · Memory */
    pulls: {
      /** `UInt32` */
      readonly number: ColType<TInt<32, false>, false>;
      /** `String` */
      readonly title: ColType<TStr, false>;
      /** `Enum8('open' = 1, 'merged' = 2, 'closed' = 3)` · closed: 'open' | 'merged' | 'closed' */
      readonly state: ColType<TEnum<"open" | "merged" | "closed">, false>;
      /** `DateTime('UTC')` */
      readonly created_at: ColType<TTime, false>;
      /**
       * `DateTime('UTC')`
       * Last update timestamp on the pull request.
       */
      readonly updated_at: ColType<TTime, false>;
      /** `Nullable(DateTime('UTC'))` */
      readonly merged_at: ColType<TTime, true>;
      /** `Nullable(DateTime('UTC'))` */
      readonly closed_at: ColType<TTime, true>;
      /**
       * `Nullable(UInt32)`
       * The first issue its body says it closes (Closes #n).
       */
      readonly closes: ColType<TInt<32, false>, true>;
      /**
       * `String`
       * Head commit SHA of the pull request.
       */
      readonly head_sha: ColType<TStr, false>;
    };
    /**
     * `chdf.run_daily` · AggregatingMergeTree
     * Sorting key: (workflow, day)
     */
    run_daily: {
      /**
       * `DateTime('UTC')` · sorting key, primary key
       * Start of UTC day.
       */
      readonly day: ColType<TTime, false>;
      /** `LowCardinality(String)` · sorting key, primary key */
      readonly workflow: ColType<TStr, false>;
      /**
       * `SimpleAggregateFunction(sum, UInt64)`
       * Completed workflow runs on this day.
       */
      readonly runs: ColType<TInt<64, false>, false>;
      /**
       * `SimpleAggregateFunction(sum, UInt64)`
       * Cumulative run duration in seconds.
       */
      readonly total_duration_s: ColType<TInt<64, false>, false>;
      /**
       * `SimpleAggregateFunction(max, UInt32)`
       * Longest single run on this day in seconds.
       */
      readonly slowest_s: ColType<TInt<32, false>, false>;
    };
    /** `chdf.runs` · Memory */
    runs: {
      /** `UInt64` */
      readonly id: ColType<TInt<64, false>, false>;
      /** `LowCardinality(String)` */
      readonly workflow: ColType<TStr, false>;
      /** `LowCardinality(String)` */
      readonly event: ColType<TStr, false>;
      /**
       * `LowCardinality(String)`
       * Workflow run status (completed, in_progress, queued, etc.).
       */
      readonly status: ColType<TStr, false>;
      /** `LowCardinality(String)` · suggested: 'success' | 'failure' | 'cancelled' | 'skipped' */
      readonly conclusion: ColType<TStr<"success" | "failure" | "cancelled" | "skipped">, false>;
      /** `DateTime('UTC')` */
      readonly created_at: ColType<TTime, false>;
      /** `UInt32` */
      readonly duration_s: ColType<TInt<32, false>, false>;
      /**
       * `String`
       * Head commit SHA the workflow run executed on.
       */
      readonly head_sha: ColType<TStr, false>;
    };
  };
};

export type ChdfSemantics = {
  chdf: {
    issues: {
      readonly entityKeys: "number";
      readonly measures: "open" | "closed" | "opened";
      readonly measureTypes: { readonly open: ColType<TInt<64, false>, false>; readonly closed: ColType<TInt<64, false>, false>; readonly opened: ColType<TInt<64, false>, false> };
      readonly dimensions: "week";
      readonly dimensionTypes: { readonly week: ColType<TDate, false> };
    };
    laws: {
      readonly measures: "checked" | "rows";
      readonly measureTypes: { readonly checked: ColType<TInt<64, false>, false>; readonly rows: ColType<TInt<64, false>, false> };
    };
    pulls: {
      readonly entityKeys: "number";
      readonly measures: "merged" | "median_hours" | "slowest_hours";
      readonly measureTypes: { readonly merged: ColType<TInt<64, false>, false>; readonly median_hours: ColType<TFloat, true>; readonly slowest_hours: ColType<TFloat, true> };
      readonly relations: { readonly issue: "chdf.issues"; readonly latest_run: "chdf.runs" };
    };
    runs: {
      readonly entityKeys: "workflow";
      readonly measures: "runs" | "failed" | "fail_rate" | "mean_s" | "p95_s" | "slowest_s" | "range_ratio";
      readonly measureTypes: { readonly runs: ColType<TInt<64, false>, false>; readonly failed: ColType<TInt<64, false>, false>; readonly fail_rate: ColType<TFloat, false>; readonly mean_s: ColType<TFloat, true>; readonly p95_s: ColType<TFloat, true>; readonly slowest_s: ColType<TInt<32, false>, true>; readonly range_ratio: ColType<TFloat, true> };
      readonly dimensions: "hour";
      readonly dimensionTypes: { readonly hour: ColType<TInt<8, false>, false> };
    };
  };
};

export type ChdfDictionaries = {
  chdf: {
    /** `chdf.issue_labels` · Dictionary (FLAT) · keys: number (UInt64) */
    issue_labels: {
      readonly keys: {
        readonly number: ColType<TInt<64, false>, false>;
      };
      readonly attributes: {
        readonly title: ColType<TStr, false>;
        readonly milestone: ColType<TStr, false>;
      };
    };
  };
};
