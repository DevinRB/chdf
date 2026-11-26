for (const port of [18123, 18124]) {
  console.log("==", port);
  const q = async (sql, params = {}, grep) => {
    const u = new URL(`http://127.0.0.1:${port}/`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
    const r = await fetch(u, { method: "POST", body: sql });
    let text = (await r.text()).trim();
    if (grep) text = text.split("\n").filter((l) => grep.test(l)).map((l) => l.trim()).join(" | ");
    console.log("  ", sql.slice(0, 130).padEnd(130), "=>", text.slice(0, 200).replace(/\n/g, " / "));
  };
  await q("DROP TABLE IF EXISTS default.fl");
  await q("CREATE TABLE default.fl (k Float64, f Float32, n UInt32) ENGINE = MergeTree ORDER BY k");
  await q("INSERT INTO default.fl SELECT number/10, number/10, number FROM numbers(100000)");
  const F = "reinterpret(unhex({p:String}), 'Float64')";
  for (const an of [0, 1]) {
    const S = ` SETTINGS enable_analyzer=${an}`;
    await q(`SELECT ${F} AS v, toTypeName(v), isConstant(${F})${S}`, { p: "0100000000000000" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Float32') AS v, toTypeName(v)${S}`, { p: "01000000" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Float64') AS v${S}`, { p: "000000000000F87F" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Float64') AS v${S}`, { p: "0000000000000080" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Float64') AS v${S}`, { p: "00000000000000" });
    await q(`SELECT quantileExactInclusiveOrNull(${F})(t.n) FROM default.fl AS t${S}`, { p: "666666666666EE3F" });
    await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k > ${F}${S}`, { p: "000000000094C140" }, /Granules: \d+\/|Condition/);
    await q(`SELECT count() FROM default.fl AS t WHERE t.k > ${F}${S}`, { p: "000000000094C140" });
    await q(`SELECT count() FROM default.fl AS t WHERE t.f = reinterpret(unhex({p:String}), 'Float32')${S}`, { p: "CDCCCC3D" });
    await q(`SELECT count() FROM default.fl AS t WHERE t.k IN (${F}, reinterpret(unhex({q:String}), 'Float64'))${S}`, { p: "000000000094C140", q: "000000000000F03F" });
    await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k IN (${F}, reinterpret(unhex({q:String}), 'Float64'))${S}`, { p: "000000000094C140", q: "000000000000F03F" }, /Granules: \d+\/|Condition/);
  }
  await q("DROP TABLE default.fl");
}
