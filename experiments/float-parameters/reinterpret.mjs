for (const port of [18123, 18124]) {
  console.log("==", port);
  const q = async (sql, params = {}) => {
    const u = new URL(`http://127.0.0.1:${port}/`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(`param_${k}`, v);
    const r = await fetch(u, { method: "POST", body: sql });
    console.log("  ", sql.slice(0, 120).padEnd(120), "=>", (await r.text()).trim().slice(0, 200).replace(/\n/g, " / "));
  };
  for (const an of [0, 1]) {
    const S = ` SETTINGS enable_analyzer=${an}`;
    await q(`SELECT reinterpret({p:Array(UInt64)}, 'Array(Float64)') AS v, toTypeName(v)${S}`, { p: "[4607182418800017408,1]" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Array(Float64)') AS v, toTypeName(v)${S}`, { p: "000000000000F03F0100000000000000" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Array(Float32)') AS v, toTypeName(v)${S}`, { p: "0000803F01000000" });
    await q(`SELECT reinterpret(unhex({p:String}), 'Array(Float32)') AS v, toTypeName(v)${S}`, { p: "" });
    await q(`SELECT 1 IN reinterpret(unhex({p:String}), 'Array(Float32)') AS v, toTypeName(v)${S}`, { p: "" });
    await q(`SELECT reinterpret({p:UInt64}, 'Float64') AS v, toTypeName(v)${S}`, { p: "1" });
  }
}
