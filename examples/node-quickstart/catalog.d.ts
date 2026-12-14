// Written by chdf pull: the static types of a catalog snapshot (catalogVersion 16fbd1de07fb0d70f52c3b79beebbfec). Do not edit: pull again.

import type { ColType, TDate, TEnum, TInt, TStr } from "@chdf/chdf";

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
