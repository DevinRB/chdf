// Thin pure registry connecting `@chdf/chdf/guide` and `@chdf/chdf/guide/packs`
// (decision 0139). Core `chdf/guide` stays lean without bundling optional pack docs;
// importing `@chdf/chdf/guide/packs` registers them automatically into this map.

export interface PackDocEntry {
  readonly summary: string;
  readonly signature: string;
  readonly example?: string;
}

let registeredPacks: Readonly<Record<string, PackDocEntry>> = Object.freeze({});

export function setPackDocs(packs: Readonly<Record<string, PackDocEntry>>): void {
  registeredPacks = packs;
}

export function getPackDocs(): Readonly<Record<string, PackDocEntry>> {
  return registeredPacks;
}
