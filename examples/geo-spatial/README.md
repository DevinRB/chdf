# Spatial Analytics, H3 Indexing & GeoParquet 1.1

Zero-dependency geospatial example combining:

- Core ClickHouse geo types (`t.Point`, `t.Polygon`, `t.H3Index`) and `geo.*` SQL builders (`geo.pointInPolygon`, `geo.h3Children`, `geo.haversineM`)
- `@chdf/chdf/geo` spatial utilities (`guardCoords`, `safeToH3`, `spatialJoin`, `geoCrosswalk`, `distanceDecay`, `parseWkb`/`toWkb`, `parseWkt`/`toWkt`, `geoBboxFilter`)
- `@chdf/chdf/parquet` pure-JS GeoParquet 1.1 writer, metadata reader, and row-group `bbox` pruning (`writeParquet`, `readParquetMetadata`, `readParquet`)

Run offline against the built `dist/` package:

```bash
npm run build
node examples/geo-spatial/index.ts
```
