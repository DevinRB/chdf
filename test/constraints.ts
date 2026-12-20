// The corpus of experiment E6 (experiments/E6/corpus.mjs, decision 0017), value for value: the tables
// whose constraints `constraintsOf` and `recognise` (src/pull.ts) are held to in test/catalog.test.ts.
// Each constraint says which shape of spec §4.2 its expression is once the server has stored it, or
// null when it must be kept as text. The experiment's own file is the record of what was measured;
// this one is what the tests read.

export const DB = "exp_e6";

/** A constraint as written: its name, CHECK or ASSUME, its expression, and the shape expected of what the server stores. */
export type Written = readonly [
  name: string,
  type: "CHECK" | "ASSUME",
  expression: string,
  shape: "in" | "compare" | "and" | "startsWith" | "length" | "lengthBetween" | "notEmpty" | null,
];

// prettier-ignore
export const SHAPES: readonly Written[] = [
  ["venue_in","CHECK","venue IN ('NYSE', 'ARCA')","in"],
  ["qty_le","CHECK","qty <= 1000","compare"],
  ["price_between","CHECK","price BETWEEN 0 AND 1e6","and"],
  ["both","CHECK","qty >= 1 AND price > 0","and"],
  ["neq","CHECK","code <> 0","compare"],
  ["lt","CHECK","price < 1.5e3","compare"],
  ["gt","CHECK","qty > 0","compare"],
  ["ge_negative","CHECK","code >= -5","compare"],
  ["literal_left","CHECK","0 < qty","compare"],
  ["decimal","CHECK","px <= 99.9999","compare"],
  ["past_2_53","CHECK","big <= 18446744073709551615","compare"],
  ["one_in","CHECK","venue IN ('NYSE')","in"],
  ["numbers_in","CHECK","code IN (1, 2, -3)","in"],
  ["and3","CHECK","qty >= 1 AND price > 0 AND venue IN ('NYSE', 'ARCA')","and"],
  ["and_between","CHECK","(price BETWEEN 1 AND 2) AND qty < 5","and"],
  ["and_nested","CHECK","((qty >= 1) AND ((price > 0) AND (code != 7)))","and"],
  ["parens","CHECK","(((qty <= 1000)))","compare"],
  ["odd_column","CHECK","`odd col` IN ('a)b', 'CHECK x', 'it''s', 'CONSTRAINT z CHECK (1', 'back\\\\slash', '`tick`', '\"dq\"', 'comma, here', '', 'tab\\there', 'ASSUME')","in"],
  ["keyword_column","CHECK","`CHECK` IN (0, 1)","in"],
  ["`qty (max)`","CHECK","qty <= 2000","compare"],
  ["`it's`","CHECK","qty <= 2001","compare"],
  ["`\"dq\"`","CHECK","qty <= 2002","compare"],
  ["`tick\\`tick`","CHECK","qty <= 2003","compare"],
  ["`CHECK`","CHECK","qty <= 2004","compare"],
  ["`ASSUME`","CHECK","qty <= 2005","compare"],
  ["`CONSTRAINT`","CHECK","qty <= 2006","compare"],
  ["`sp ace, comma) CHECK (`","CHECK","qty <= 2007","compare"],
  ["`größe`","CHECK","qty <= 2008","compare"],
  ["`back\\\\slash`","CHECK","qty <= 2009","compare"],
  ["assumed","ASSUME","qty < 5000","compare"],
  ["assumed_in","ASSUME","venue IN ('NYSE', 'ARCA', 'IEX')","in"],
  ["fn","CHECK","length(venue) < 10","length"],
  ["not_in","CHECK","venue NOT IN ('X')",null],
  ["two_columns","CHECK","qty < big",null],
  ["arithmetic","CHECK","qty + 1 < 5",null],
  ["cast_fn","CHECK","qty <= toUInt32(1000)",null],
  ["cast_op","CHECK","qty <= 1000::UInt32",null],
  ["not_null","CHECK","note IS NOT NULL",null],
  ["and_with_fn","CHECK","qty >= 1 AND length(venue) < 10","and"],
  ["tuple_in","CHECK","(venue, qty) IN (('A', 1))",null],
  ["negated","CHECK","NOT (qty > 5)",null],
  ["lambda","CHECK","arrayAll(x -> x > 0, [qty])",null],
  ["case_when","CHECK","CASE WHEN qty > 1 THEN price > 0 ELSE 1 END",null],
  ["in_with_fn","CHECK","venue IN (upper('a'), 'B')",null],
  ["mixed_or_and","CHECK","qty >= 1 AND price > 0 OR code = 1",null],
];

/**
 * A comparison of a column with a text literal. These are in a table of their own because no server tried
 * will create a table that has one of them beside a numeric range: see QUIRK.
 */
// prettier-ignore
export const TEXT_COMPARISONS: readonly Written[] = [
  ["eq","CHECK","venue = 'NYSE'","compare"],
  ["date_text","CHECK","d >= '2020-01-01'","compare"],
  ["tick_column","CHECK","`tick\\`col` != ') ENGINE = Memory'","compare"],
  ["either","CHECK","venue = 'A' OR qty < 5",null],
  ["like","CHECK","venue LIKE 'N%'",null],
];

/** Two constraints of §4.2's shapes that no engine tried will hold on one table. */
export const QUIRK = "CREATE TABLE exp_e6.quirk (venue String, price Float64, CONSTRAINT price_between CHECK price BETWEEN 0 AND 1e6, CONSTRAINT eq CHECK venue = 'NYSE') ENGINE = Memory";

export interface CorpusTable {
  readonly name: string;
  readonly sql: string;
  /** Statements run after the table is created. */
  readonly after?: readonly string[];
  /** Its constraints, in the order they are declared. An expression is "" where only the shape is stated. */
  readonly expect: readonly Written[];
}

// prettier-ignore
export const TABLES: readonly CorpusTable[] = [
  { name: "shapes", sql: "CREATE TABLE exp_e6.shapes (venue String, qty UInt32, price Float64, d Date, `odd col` String, code Int32, note Nullable(String),\n  px Decimal(18, 4), big UInt64, `tick\\`col` String, `CONSTRAINT` String, `CHECK` UInt8, CONSTRAINT venue_in CHECK venue IN ('NYSE', 'ARCA'),\n  CONSTRAINT qty_le CHECK qty <= 1000,\n  CONSTRAINT price_between CHECK price BETWEEN 0 AND 1e6,\n  CONSTRAINT both CHECK qty >= 1 AND price > 0,\n  CONSTRAINT neq CHECK code <> 0,\n  CONSTRAINT lt CHECK price < 1.5e3,\n  CONSTRAINT gt CHECK qty > 0,\n  CONSTRAINT ge_negative CHECK code >= -5,\n  CONSTRAINT literal_left CHECK 0 < qty,\n  CONSTRAINT decimal CHECK px <= 99.9999,\n  CONSTRAINT past_2_53 CHECK big <= 18446744073709551615,\n  CONSTRAINT one_in CHECK venue IN ('NYSE'),\n  CONSTRAINT numbers_in CHECK code IN (1, 2, -3),\n  CONSTRAINT and3 CHECK qty >= 1 AND price > 0 AND venue IN ('NYSE', 'ARCA'),\n  CONSTRAINT and_between CHECK (price BETWEEN 1 AND 2) AND qty < 5,\n  CONSTRAINT and_nested CHECK ((qty >= 1) AND ((price > 0) AND (code != 7))),\n  CONSTRAINT parens CHECK (((qty <= 1000))),\n  CONSTRAINT odd_column CHECK `odd col` IN ('a)b', 'CHECK x', 'it''s', 'CONSTRAINT z CHECK (1', 'back\\\\slash', '`tick`', '\"dq\"', 'comma, here', '', 'tab\\there', 'ASSUME'),\n  CONSTRAINT keyword_column CHECK `CHECK` IN (0, 1),\n  CONSTRAINT `qty (max)` CHECK qty <= 2000,\n  CONSTRAINT `it's` CHECK qty <= 2001,\n  CONSTRAINT `\"dq\"` CHECK qty <= 2002,\n  CONSTRAINT `tick\\`tick` CHECK qty <= 2003,\n  CONSTRAINT `CHECK` CHECK qty <= 2004,\n  CONSTRAINT `ASSUME` CHECK qty <= 2005,\n  CONSTRAINT `CONSTRAINT` CHECK qty <= 2006,\n  CONSTRAINT `sp ace, comma) CHECK (` CHECK qty <= 2007,\n  CONSTRAINT `größe` CHECK qty <= 2008,\n  CONSTRAINT `back\\\\slash` CHECK qty <= 2009,\n  CONSTRAINT assumed ASSUME qty < 5000,\n  CONSTRAINT assumed_in ASSUME venue IN ('NYSE', 'ARCA', 'IEX'),\n  CONSTRAINT fn CHECK length(venue) < 10,\n  CONSTRAINT not_in CHECK venue NOT IN ('X'),\n  CONSTRAINT two_columns CHECK qty < big,\n  CONSTRAINT arithmetic CHECK qty + 1 < 5,\n  CONSTRAINT cast_fn CHECK qty <= toUInt32(1000),\n  CONSTRAINT cast_op CHECK qty <= 1000::UInt32,\n  CONSTRAINT not_null CHECK note IS NOT NULL,\n  CONSTRAINT and_with_fn CHECK qty >= 1 AND length(venue) < 10,\n  CONSTRAINT tuple_in CHECK (venue, qty) IN (('A', 1)),\n  CONSTRAINT negated CHECK NOT (qty > 5),\n  CONSTRAINT lambda CHECK arrayAll(x -> x > 0, [qty]),\n  CONSTRAINT case_when CHECK CASE WHEN qty > 1 THEN price > 0 ELSE 1 END,\n  CONSTRAINT in_with_fn CHECK venue IN (upper('a'), 'B'),\n  CONSTRAINT mixed_or_and CHECK qty >= 1 AND price > 0 OR code = 1) ENGINE = MergeTree ORDER BY venue", expect: SHAPES },
  { name: "text_comparisons", sql: "CREATE TABLE exp_e6.text_comparisons (venue String, qty UInt32, price Float64, d Date, `odd col` String, code Int32, note Nullable(String),\n  px Decimal(18, 4), big UInt64, `tick\\`col` String, `CONSTRAINT` String, `CHECK` UInt8, CONSTRAINT eq CHECK venue = 'NYSE',\n  CONSTRAINT date_text CHECK d >= '2020-01-01',\n  CONSTRAINT tick_column CHECK `tick\\`col` != ') ENGINE = Memory',\n  CONSTRAINT either CHECK venue = 'A' OR qty < 5,\n  CONSTRAINT like CHECK venue LIKE 'N%') ENGINE = MergeTree ORDER BY venue", expect: TEXT_COMPARISONS },
  { name: "decoys", sql: "CREATE TABLE exp_e6.decoys (\n      `CONSTRAINT` String DEFAULT 'CONSTRAINT x CHECK y' COMMENT 'CONSTRAINT c CHECK (1 = 1), CONSTRAINT d ASSUME 1',\n      `CHECK` Enum8('CONSTRAINT e CHECK 1' = 1, 'a,b)' = 2),\n      `ASSUME` Tuple(a String, b Decimal(18, 4)),\n      qty UInt32 DEFAULT if(1 > 0, 1, 2) CODEC(Delta(4), ZSTD(1)),\n      venue LowCardinality(String),\n      INDEX `CONSTRAINT i CHECK` (qty) TYPE minmax GRANULARITY 1,\n      PROJECTION p (SELECT venue, count() GROUP BY venue)\n    ) ENGINE = MergeTree ORDER BY venue COMMENT 'CONSTRAINT t CHECK (qty > 0), CONSTRAINT u ASSUME qty < 1'", expect: [] },
  { name: "mixed", sql: "CREATE TABLE exp_e6.mixed (\n      venue String COMMENT ', CONSTRAINT fake CHECK venue IN (''x'')',\n      CONSTRAINT first CHECK venue IN ('a', 'b'),\n      qty UInt32,\n      INDEX i (qty) TYPE set(10) GRANULARITY 1,\n      CONSTRAINT second ASSUME qty < 10,\n      PROJECTION p (SELECT venue, sum(qty) GROUP BY venue)\n    ) ENGINE = MergeTree ORDER BY venue", after: ["ALTER TABLE exp_e6.mixed ADD CONSTRAINT third CHECK qty BETWEEN 1 AND 9","ALTER TABLE exp_e6.mixed ADD CONSTRAINT `fourth, added` CHECK length(venue) > 0"], expect: [["first","CHECK","","in"],["second","ASSUME","","compare"],["third","CHECK","","and"],["`fourth, added`","CHECK","","length"]] },
  { name: "plain", sql: "CREATE TABLE exp_e6.plain (a UInt8, b String) ENGINE = MergeTree ORDER BY a", expect: [] },
  { name: "in_memory", sql: "CREATE TABLE exp_e6.in_memory (a UInt8, CONSTRAINT small CHECK a < 10) ENGINE = Memory", expect: [["small","CHECK","","compare"]] },
  { name: "a_view", sql: "CREATE VIEW exp_e6.a_view AS (SELECT a, 'CONSTRAINT v CHECK a' AS s FROM exp_e6.plain WHERE a IN (1, 2))", expect: [] },
  { name: "a_mv", sql: "CREATE MATERIALIZED VIEW exp_e6.a_mv (a UInt8, n UInt64) ENGINE = SummingMergeTree ORDER BY a AS SELECT a, count() AS n FROM exp_e6.plain GROUP BY a", expect: [] },
];

/** The name a constraint has once stored: the quotes and their escapes removed. */
export const storedName = (written: string): string => (written.startsWith("`") ? written.slice(1, -1).replace(/\\(.)/g, "$1") : written);

/** Statements `constraintsOf` must refuse, with the reason. */
// prettier-ignore
export const MALFORMED: readonly (readonly [why: string, statement: string])[] = [
  ["not a statement it knows","SELECT 1"],
  ["a string that never ends","CREATE TABLE t (a String DEFAULT 'oops, CONSTRAINT c CHECK a = 1) ENGINE = Memory"],
  ["a name that never ends","CREATE TABLE t (`a String, CONSTRAINT c CHECK a = 1) ENGINE = Memory"],
  ["a column list that never closes","CREATE TABLE t (a String, CONSTRAINT c CHECK (a = '1') ENGINE = Memory"],
  ["a bracket closed by the wrong one","CREATE TABLE t (a String, CONSTRAINT c CHECK a IN ('1'], b UInt8) ENGINE = Memory"],
  ["a constraint of a kind it does not know","CREATE TABLE t (a String, CONSTRAINT c UNIQUE (a)) ENGINE = Memory"],
  ["a constraint with no name","CREATE TABLE t (a String, CONSTRAINT CHECK a = '1') ENGINE = Memory"],
  ["a constraint with no expression","CREATE TABLE t (a String, CONSTRAINT c CHECK) ENGINE = Memory"],
  ["an unquoted column called constraint","CREATE TABLE t (constraint String, a UInt8) ENGINE = Memory"],
  ["a comment, which the server never prints","CREATE TABLE t (a String -- CONSTRAINT c CHECK a = '1'\n) ENGINE = Memory"],
];
