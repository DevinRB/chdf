for (const port of [18123, 18124]) {
  console.log("==", port);
  const q = async (sql, params = {}, grep) => {
    const u = new URL(`http://127.0.0.1:${port}/`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
    const r = await fetch(u, { method: "POST", body: sql });
    let text = (await r.text()).trim();
    if (grep) text = text.split("\n").filter((l) => grep.test(l)).map((l) => l.trim()).join(" | ");
    console.log("  ", sql.slice(0, 110).padEnd(110), "=>", text.slice(0, 260).replace(/\n/g, " / "));
  };
  await q("DROP TABLE IF EXISTS default.fl");
  await q("CREATE TABLE default.fl (k Float64, f Float32, n UInt32) ENGINE = MergeTree ORDER BY k");
  await q("INSERT INTO default.fl SELECT number/10, number/10, number FROM numbers(100000)");
  for (const an of [0, 1]) {
    console.log("-- analyzer", an);
    const S = ` SETTINGS enable_analyzer=${an}`;
    const A64 = "arrayMap(_chdf_v -> reinterpretAsFloat64(_chdf_v), {p:Array(UInt64)})";
    await q(`SELECT reinterpretAsFloat64({p:UInt64}) AS v, toTypeName(v)${S}`, { p: "1" });
    await q(`SELECT reinterpretAsFloat32({p:UInt32}) AS v, toTypeName(v)${S}`, { p: "1" });
    await q(`SELECT reinterpretAsFloat64({p:UInt64}) AS v, reinterpretAsFloat64({q:UInt64}) AS w, reinterpretAsFloat64({r:UInt64}) AS x, reinterpretAsFloat64({s:UInt64}) AS y${S}`, { p: "9221120237041090560", q: "9218868437227405312", r: "18442240474082181120", s: "9223372036854775808" });
    await q(`SELECT count(), toTypeName(${A64}) FROM default.fl AS t WHERE t.k IN ${A64}${S}`, { p: "[4607182418800017408,4611686018427387904,0]" });
    await q(`SELECT count() FROM default.fl AS t WHERE t.k IN ${A64}${S}`, { p: "[]" });
    await q(`SELECT count() FROM default.fl AS t WHERE t.f IN arrayMap(_chdf_v -> reinterpretAsFloat32(_chdf_v), {p:Array(UInt32)})${S}`, { p: "[1065353216]" });
    await q(`SELECT quantileExactInclusiveOrNull(reinterpretAsFloat64({p:UInt64}))(t.n) FROM default.fl AS t${S}`, { p: "4606732058837280358" });
    await q(`SELECT quantileExactInclusiveOrNull({p:Float64})(t.n) FROM default.fl AS t${S}`, { p: "0.95" });
    await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k > reinterpretAsFloat64({p:UInt64})${S}`, { p: "4666723172467343360" }, /Granules|Condition/);
    await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k > {p:Float64}${S}`, { p: "9000" }, /Granules|Condition/);
    await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k IN ${A64}${S}`, { p: "[4607182418800017408]" }, /Granules|Condition/);
    await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k IN {p:Array(Float64)}${S}`, { p: "[1]" }, /Granules|Condition/);
  }
  await q("DROP TABLE default.fl");
}
