for (const port of [18123, 18124]) {
  console.log("==", port);
  const q = async (sql, params = {}, grep) => {
    const u = new URL(`http://127.0.0.1:${port}/`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
    const r = await fetch(u, { method: "POST", body: sql });
    let text = (await r.text()).trim();
    if (grep) text = text.split("\n").filter((l) => grep.test(l)).map((l) => l.trim()).join(" | ");
    console.log("  ", sql.slice(0, 150).padEnd(150), "=>", text.slice(0, 200).replace(/\n/g, " / "));
  };
  await q("DROP TABLE IF EXISTS default.fl");
  await q("CREATE TABLE default.fl (k Float64, f Float32, n Nullable(Float64)) ENGINE = MergeTree ORDER BY k");
  await q("INSERT INTO default.fl SELECT number/10, number/10, if(number % 2 = 0, NULL, number) FROM numbers(100000)");
  const one = "4607182418800017408", two = "4611686018427387904";
  for (const an of [0, 1]) {
    console.log("-- analyzer", an);
    for (const tn of [0, 1]) {
      const S = ` SETTINGS enable_analyzer=${an}, transform_null_in=${tn}`;
      const forms = {
        text: ["{p:Array(Float64)}", { p: "[1,2,0]" }, { p: "[]" }],
        sub: ["(SELECT reinterpretAsFloat64(arrayJoin({p:Array(UInt64)})))", { p: `[${one},${two},0]` }, { p: "[]" }],
        hex: ["reinterpret(unhex({p:String}), 'Array(Float64)')", { p: "000000000000F03F00000000000000400000000000000000" }, { p: "" }],
      };
      for (const [name, [rhs, p, empty]] of Object.entries(forms)) {
        console.log(" ", name, "transform_null_in", tn);
        await q(`SELECT count() FROM default.fl AS t WHERE t.k IN ${rhs}${S}`, p);
        await q(`SELECT count() FROM default.fl AS t WHERE t.k IN ${rhs}${S}`, empty);
        await q(`SELECT t.n IN ${rhs} AS r, count() FROM default.fl AS t WHERE t.k < 0.35 GROUP BY r ORDER BY r${S}`, { p: p.p.replace(/0\]$/, "0]") });
        await q(`SELECT NOT (t.n IN ${rhs}) AS r, count() FROM default.fl AS t WHERE t.k < 0.35 GROUP BY r ORDER BY r${S}`, p);
        await q(`EXPLAIN indexes=1 SELECT count() FROM default.fl AS t WHERE t.k IN ${rhs}${S}`, p, /Granules: \d+\/|Condition/);
      }
    }
  }
  await q("DROP TABLE default.fl");
}
