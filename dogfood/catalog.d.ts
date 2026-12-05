// Written by chdf pull: the static types of a catalog snapshot (catalogVersion 97100cbe8fc9b4384352e7b0643ea512). Do not edit: pull again.

import type { ColType, TArray, TBool, TEnum, TInt, TStr, TTime } from "../src/index.ts";

export type Chdf = {
  chdf: {
    issues: {
      readonly number: ColType<TInt<32, false>, false>;
      readonly title: ColType<TStr, false>;
      readonly state: ColType<TEnum<"open" | "closed">, false>;
      readonly kind: ColType<TStr<"package" | "experiment" | "decision" | "friction" | "bug">, false>;
      readonly milestone: ColType<TStr, false>;
      readonly status: ColType<TEnum<"ready" | "doing" | "blocked" | "done" | "dropped">, false>;
      readonly blocked_by: ColType<TInt<16, false>, false>;
      readonly assignee: ColType<TStr, false>;
      readonly pull: ColType<TInt<32, false>, true>;
      readonly owner: ColType<TBool, false>;
      readonly labels: ColType<TArray<TStr, false>, false>;
      readonly created_at: ColType<TTime, false>;
      readonly active_at: ColType<TTime, false>;
      readonly closed_at: ColType<TTime, true>;
    };
    laws: {
      readonly id: ColType<TStr, false>;
      readonly law: ColType<TStr, false>;
      readonly part: ColType<TStr, false>;
      readonly kind: ColType<TEnum<"law" | "rule">, false>;
      readonly evidence: ColType<TStr, false>;
      readonly check: ColType<TStr, false>;
      readonly due: ColType<TEnum<"M0" | "M1A" | "M1B" | "M1C" | "M2" | "M3" | "M4" | "M5">, false>;
      readonly checked: ColType<TBool, false>;
    };
    members: {
      readonly name: ColType<TStr, false>;
      readonly area: ColType<TStr, false>;
      readonly built: ColType<TBool, false>;
      readonly package: ColType<TStr, false>;
      readonly issue: ColType<TInt<32, false>, true>;
      readonly issue_state: ColType<TEnum<"open" | "closed" | "unknown">, true>;
    };
    pulls: {
      readonly number: ColType<TInt<32, false>, false>;
      readonly title: ColType<TStr, false>;
      readonly state: ColType<TEnum<"open" | "merged" | "closed">, false>;
      readonly created_at: ColType<TTime, false>;
      readonly merged_at: ColType<TTime, true>;
      readonly closed_at: ColType<TTime, true>;
      readonly closes: ColType<TInt<32, false>, true>;
      readonly ci: ColType<TEnum<"passing" | "failing" | "pending" | "none">, false>;
    };
    run_daily: {
      readonly day: ColType<TTime, false>;
      readonly workflow: ColType<TStr, false>;
      readonly runs: ColType<TInt<64, false>, false>;
      readonly total_duration_s: ColType<TInt<64, false>, false>;
      readonly slowest_s: ColType<TInt<32, false>, false>;
    };
    runs: {
      readonly id: ColType<TInt<64, false>, false>;
      readonly workflow: ColType<TStr, false>;
      readonly event: ColType<TStr, false>;
      readonly conclusion: ColType<TStr<"success" | "failure" | "cancelled" | "skipped">, false>;
      readonly created_at: ColType<TTime, false>;
      readonly duration_s: ColType<TInt<32, false>, false>;
    };
  };
};

export type ChdfSemantics = {
  chdf: {
    issues: {
      readonly measures: "open" | "closed" | "opened";
      readonly dimensions: "week";
    };
    laws: {
      readonly measures: "checked" | "rows";
    };
    pulls: {
      readonly measures: "merged" | "median_hours" | "slowest_hours";
      readonly relations: { readonly issue: "chdf.issues" };
    };
    runs: {
      readonly measures: "runs" | "failed" | "fail_rate" | "mean_s" | "p95_s" | "slowest_s" | "range_ratio";
      readonly dimensions: "hour";
    };
  };
};
