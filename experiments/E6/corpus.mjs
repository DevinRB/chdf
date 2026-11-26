// The tables E6 creates. Each constraint says which shape of spec §4.2 it is expected to be
// recognised as once the server has stored it, or null when it must be kept as text.

export const DB = "exp_e6";

const COLUMNS = `venue String, qty UInt32, price Float64, d Date, \`odd col\` String, code Int32, note Nullable(String),
  px Decimal(18, 4), big UInt64, \`tick\\\`col\` String, \`CONSTRAINT\` String, \`CHECK\` UInt8`;

/** [name as written, CHECK | ASSUME, expression as written, expected shape or null] */
export const SHAPES = [
  // The four shapes, plainly.
  ["venue_in", "CHECK", "venue IN ('NYSE', 'ARCA')", "in"],
  ["qty_le", "CHECK", "qty <= 1000", "compare"],
  ["price_between", "CHECK", "price BETWEEN 0 AND 1e6", "and"], // the server stores BETWEEN as two comparisons
  ["both", "CHECK", "qty >= 1 AND price > 0", "and"],
  // Each comparison, and a literal on either side.
  ["neq", "CHECK", "code <> 0", "compare"],
  ["lt", "CHECK", "price < 1.5e3", "compare"],
  ["gt", "CHECK", "qty > 0", "compare"],
  ["ge_negative", "CHECK", "code >= -5", "compare"],
  ["literal_left", "CHECK", "0 < qty", "compare"],
  ["decimal", "CHECK", "px <= 99.9999", "compare"],
  ["past_2_53", "CHECK", "big <= 18446744073709551615", "compare"],
  // IN lists.
  ["one_in", "CHECK", "venue IN ('NYSE')", "in"],
  ["numbers_in", "CHECK", "code IN (1, 2, -3)", "in"],
  // AND of those.
  ["and3", "CHECK", "qty >= 1 AND price > 0 AND venue IN ('NYSE', 'ARCA')", "and"],
  ["and_between", "CHECK", "(price BETWEEN 1 AND 2) AND qty < 5", "and"],
  ["and_nested", "CHECK", "((qty >= 1) AND ((price > 0) AND (code != 7)))", "and"],
  ["parens", "CHECK", "(((qty <= 1000)))", "compare"],
  // Awkward spellings: quoted columns, and literals that look like syntax.
  ["odd_column", "CHECK", "`odd col` IN ('a)b', 'CHECK x', 'it''s', 'CONSTRAINT z CHECK (1', 'back\\\\slash', '`tick`', '\"dq\"', 'comma, here', '', 'tab\\there', 'ASSUME')", "in"],
  ["keyword_column", "CHECK", "`CHECK` IN (0, 1)", "in"],
  // Constraint names that need quotes.
  ["`qty (max)`", "CHECK", "qty <= 2000", "compare"],
  ["`it's`", "CHECK", "qty <= 2001", "compare"],
  ['`"dq"`', "CHECK", "qty <= 2002", "compare"],
  ["`tick\\`tick`", "CHECK", "qty <= 2003", "compare"],
  ["`CHECK`", "CHECK", "qty <= 2004", "compare"],
  ["`ASSUME`", "CHECK", "qty <= 2005", "compare"],
  ["`CONSTRAINT`", "CHECK", "qty <= 2006", "compare"],
  ["`sp ace, comma) CHECK (`", "CHECK", "qty <= 2007", "compare"],
  ["`größe`", "CHECK", "qty <= 2008", "compare"],
  ["`back\\\\slash`", "CHECK", "qty <= 2009", "compare"],
  // ASSUME.
  ["assumed", "ASSUME", "qty < 5000", "compare"],
  ["assumed_in", "ASSUME", "venue IN ('NYSE', 'ARCA', 'IEX')", "in"],
  // Not one of the four: kept as text.
  ["fn", "CHECK", "length(venue) < 10", null],
  ["not_in", "CHECK", "venue NOT IN ('X')", null],
  ["two_columns", "CHECK", "qty < big", null],
  ["arithmetic", "CHECK", "qty + 1 < 5", null],
  ["cast_fn", "CHECK", "qty <= toUInt32(1000)", null],
  ["cast_op", "CHECK", "qty <= 1000::UInt32", null],
  ["not_null", "CHECK", "note IS NOT NULL", null],
  ["and_with_fn", "CHECK", "qty >= 1 AND length(venue) < 10", null],
  ["tuple_in", "CHECK", "(venue, qty) IN (('A', 1))", null],
  ["negated", "CHECK", "NOT (qty > 5)", null],
  ["lambda", "CHECK", "arrayAll(x -> x > 0, [qty])", null],
  ["case_when", "CHECK", "CASE WHEN qty > 1 THEN price > 0 ELSE 1 END", null],
  ["in_with_fn", "CHECK", "venue IN (upper('a'), 'B')", null],
  ["mixed_or_and", "CHECK", "qty >= 1 AND price > 0 OR code = 1", null],
];

// A comparison of a column with a text literal. These are in a table of their own because neither server
// will create a table that has one of them beside a numeric range: see QUIRK.
export const TEXT_COMPARISONS = [
  ["eq", "CHECK", "venue = 'NYSE'", "compare"],
  ["date_text", "CHECK", "d >= '2020-01-01'", "compare"],
  ["tick_column", "CHECK", "`tick\\`col` != ') ENGINE = Memory'", "compare"],
  ["either", "CHECK", "venue = 'A' OR qty < 5", null],
  ["like", "CHECK", "venue LIKE 'N%'", null],
];

/** Two constraints of §4.2's shapes that no engine tried will hold on one table. */
export const QUIRK = `CREATE TABLE ${DB}.quirk (venue String, price Float64, CONSTRAINT price_between CHECK price BETWEEN 0 AND 1e6, CONSTRAINT eq CHECK venue = 'NYSE') ENGINE = Memory`;

const constraint = ([name, type, expression]) => `CONSTRAINT ${name} ${type} ${expression}`;

export const TABLES = [
  // Everything in one CREATE.
  { name: "shapes", sql: `CREATE TABLE ${DB}.shapes (${COLUMNS}, ${SHAPES.map(constraint).join(",\n  ")}) ENGINE = MergeTree ORDER BY venue`, expect: SHAPES },
  { name: "text_comparisons", sql: `CREATE TABLE ${DB}.text_comparisons (${COLUMNS}, ${TEXT_COMPARISONS.map(constraint).join(",\n  ")}) ENGINE = MergeTree ORDER BY venue`, expect: TEXT_COMPARISONS },
  // No constraint, and everything that looks like one.
  {
    name: "decoys",
    sql: `CREATE TABLE ${DB}.decoys (
      \`CONSTRAINT\` String DEFAULT 'CONSTRAINT x CHECK y' COMMENT 'CONSTRAINT c CHECK (1 = 1), CONSTRAINT d ASSUME 1',
      \`CHECK\` Enum8('CONSTRAINT e CHECK 1' = 1, 'a,b)' = 2),
      \`ASSUME\` Tuple(a String, b Decimal(18, 4)),
      qty UInt32 DEFAULT if(1 > 0, 1, 2) CODEC(Delta(4), ZSTD(1)),
      venue LowCardinality(String),
      INDEX \`CONSTRAINT i CHECK\` (qty) TYPE minmax GRANULARITY 1,
      PROJECTION p (SELECT venue, count() GROUP BY venue)
    ) ENGINE = MergeTree ORDER BY venue COMMENT 'CONSTRAINT t CHECK (qty > 0), CONSTRAINT u ASSUME qty < 1'`,
    expect: [],
  },
  // Constraints between the decoys, and one added later.
  {
    name: "mixed",
    sql: `CREATE TABLE ${DB}.mixed (
      venue String COMMENT ', CONSTRAINT fake CHECK venue IN (''x'')',
      CONSTRAINT first CHECK venue IN ('a', 'b'),
      qty UInt32,
      INDEX i (qty) TYPE set(10) GRANULARITY 1,
      CONSTRAINT second ASSUME qty < 10,
      PROJECTION p (SELECT venue, sum(qty) GROUP BY venue)
    ) ENGINE = MergeTree ORDER BY venue`,
    after: [`ALTER TABLE ${DB}.mixed ADD CONSTRAINT third CHECK qty BETWEEN 1 AND 9`, `ALTER TABLE ${DB}.mixed ADD CONSTRAINT \`fourth, added\` CHECK length(venue) > 0`],
    expect: [["first", "CHECK", "", "in"], ["second", "ASSUME", "", "compare"], ["third", "CHECK", "", "and"], ["`fourth, added`", "CHECK", "", null]],
  },
  { name: "plain", sql: `CREATE TABLE ${DB}.plain (a UInt8, b String) ENGINE = MergeTree ORDER BY a`, expect: [] },
  { name: "in_memory", sql: `CREATE TABLE ${DB}.in_memory (a UInt8, CONSTRAINT small CHECK a < 10) ENGINE = Memory`, expect: [["small", "CHECK", "", "compare"]] },
  { name: "a_view", sql: `CREATE VIEW ${DB}.a_view AS (SELECT a, 'CONSTRAINT v CHECK a' AS s FROM ${DB}.plain WHERE a IN (1, 2))`, expect: [] },
  { name: "a_mv", sql: `CREATE MATERIALIZED VIEW ${DB}.a_mv (a UInt8, n UInt64) ENGINE = SummingMergeTree ORDER BY a AS SELECT a, count() AS n FROM ${DB}.plain GROUP BY a`, expect: [] },
];

/** The name a constraint has once stored: the quotes and their escapes removed. */
export const storedName = (written) => (written.startsWith("`") ? written.slice(1, -1).replace(/\\(.)/g, "$1") : written);

/** Statements `extractConstraints` must refuse, with the reason. */
export const MALFORMED = [
  ["not a statement it knows", "SELECT 1"],
  ["a string that never ends", "CREATE TABLE t (a String DEFAULT 'oops, CONSTRAINT c CHECK a = 1) ENGINE = Memory"],
  ["a name that never ends", "CREATE TABLE t (`a String, CONSTRAINT c CHECK a = 1) ENGINE = Memory"],
  ["a column list that never closes", "CREATE TABLE t (a String, CONSTRAINT c CHECK (a = '1') ENGINE = Memory"],
  ["a bracket closed by the wrong one", "CREATE TABLE t (a String, CONSTRAINT c CHECK a IN ('1'], b UInt8) ENGINE = Memory"],
  ["a constraint of a kind it does not know", "CREATE TABLE t (a String, CONSTRAINT c UNIQUE (a)) ENGINE = Memory"],
  ["a constraint with no name", "CREATE TABLE t (a String, CONSTRAINT CHECK a = '1') ENGINE = Memory"],
  ["a constraint with no expression", "CREATE TABLE t (a String, CONSTRAINT c CHECK) ENGINE = Memory"],
  ["an unquoted column called constraint", "CREATE TABLE t (constraint String, a UInt8) ENGINE = Memory"],
  ["a comment, which the server never prints", "CREATE TABLE t (a String -- CONSTRAINT c CHECK a = '1'\n) ENGINE = Memory"],
];
