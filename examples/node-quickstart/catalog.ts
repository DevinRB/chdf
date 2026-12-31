// Written by chdf pull --module: self-contained catalog module (catalogVersion 16fbd1de07fb0d70f52c3b79beebbfec). Do not edit: pull again.

import { catalog, connect } from "@chdf/chdf";
import type { Catalog, CatalogSnapshot, ColType, ConnectOptions, Connection, TDate, TEnum, TInt, TStr } from "@chdf/chdf";

export type Chdf = {
  default: {
    /**
     * `default.uk_price_paid` · MergeTree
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

export const snapshot: CatalogSnapshot = {
  "snapshotVersion": "0.5",
  "serverVersion": "26.8.1",
  "pulledAt": "2026-12-14T00:53:30Z",
  "catalogVersion": "16fbd1de07fb0d70f52c3b79beebbfec",
  "tables": [
    {
      "database": "default",
      "table": "uk_price_paid",
      "engine": "MergeTree",
      "sortingKey": [
        "postcode1",
        "postcode2",
        "addr1",
        "addr2"
      ],
      "primaryKey": [
        "postcode1",
        "postcode2",
        "addr1",
        "addr2"
      ],
      "columns": [
        {
          "name": "price",
          "position": 1,
          "typeText": "UInt32",
          "dtype": {
            "kind": "int",
            "bits": 32,
            "signed": false
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "date",
          "position": 2,
          "typeText": "Date",
          "dtype": {
            "kind": "date",
            "wide": false
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "postcode1",
          "position": 3,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": true,
            "primary": true,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "postcode2",
          "position": 4,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": true,
            "primary": true,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "type",
          "position": 5,
          "typeText": "Enum8('other' = 0, 'terraced' = 1, 'semi-detached' = 2, 'detached' = 3, 'flat' = 4)",
          "dtype": {
            "kind": "enum",
            "bits": 8,
            "members": [
              [
                "other",
                0
              ],
              [
                "terraced",
                1
              ],
              [
                "semi-detached",
                2
              ],
              [
                "detached",
                3
              ],
              [
                "flat",
                4
              ]
            ]
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {
            "list": {
              "standing": "closed",
              "sources": [
                "type"
              ],
              "values": [
                {
                  "value": "other"
                },
                {
                  "value": "terraced"
                },
                {
                  "value": "semi-detached"
                },
                {
                  "value": "detached"
                },
                {
                  "value": "flat"
                }
              ]
            }
          }
        },
        {
          "name": "is_new",
          "position": 6,
          "typeText": "UInt8",
          "dtype": {
            "kind": "int",
            "bits": 8,
            "signed": false
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "duration",
          "position": 7,
          "typeText": "Enum8('unknown' = 0, 'freehold' = 1, 'leasehold' = 2)",
          "dtype": {
            "kind": "enum",
            "bits": 8,
            "members": [
              [
                "unknown",
                0
              ],
              [
                "freehold",
                1
              ],
              [
                "leasehold",
                2
              ]
            ]
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {
            "list": {
              "standing": "closed",
              "sources": [
                "type"
              ],
              "values": [
                {
                  "value": "unknown"
                },
                {
                  "value": "freehold"
                },
                {
                  "value": "leasehold"
                }
              ]
            }
          }
        },
        {
          "name": "addr1",
          "position": 8,
          "typeText": "String",
          "dtype": {
            "kind": "string"
          },
          "keys": {
            "sorting": true,
            "primary": true,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "addr2",
          "position": 9,
          "typeText": "String",
          "dtype": {
            "kind": "string"
          },
          "keys": {
            "sorting": true,
            "primary": true,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "street",
          "position": 10,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "locality",
          "position": 11,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "town",
          "position": 12,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "district",
          "position": 13,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        },
        {
          "name": "county",
          "position": 14,
          "typeText": "LowCardinality(String)",
          "dtype": {
            "kind": "lowCardinality",
            "inner": {
              "kind": "string"
            }
          },
          "keys": {
            "sorting": false,
            "primary": false,
            "partition": false,
            "sampling": false
          },
          "domain": {}
        }
      ],
      "constraints": [],
      "roles": {
        "inferred": {
          "dimensions": [
            [
              "postcode1",
              {}
            ],
            [
              "postcode2",
              {}
            ],
            [
              "type",
              {}
            ],
            [
              "duration",
              {}
            ],
            [
              "street",
              {}
            ],
            [
              "locality",
              {}
            ],
            [
              "town",
              {}
            ],
            [
              "district",
              {}
            ],
            [
              "county",
              {}
            ]
          ]
        },
        "annotated": {
          "eventTime": "date"
        }
      }
    }
  ],
  "dictionaries": []
} as unknown as CatalogSnapshot;

export const db: Catalog<Chdf>["db"] = catalog<Chdf>(snapshot).db;

export function connectCatalog(options: Omit<ConnectOptions, "snapshot">): Promise<Connection<Chdf>> {
  return connect<Chdf>({ ...options, snapshot });
}
