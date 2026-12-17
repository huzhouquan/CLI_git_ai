type Label = "block" | "pass";
export function score(
  rows: {
    expected: Label;
    targetOnly: Label;
    baseline: Label;
    incremental: Label;
  }[],
  key: "targetOnly" | "baseline" | "incremental",
) {
  let tp = 0,
    fp = 0,
    tn = 0,
    fn = 0;
  for (const row of rows) {
    if (row.expected === "block") {
      if (row[key] === "block") tp++;
      else fn++;
    } else if (row[key] === "block") fp++;
    else tn++;
  }
  const ratio = (n: number, d: number) => (d ? n / d : null);
  return {
    tp,
    fp,
    tn,
    fn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    fpr: ratio(fp, fp + tn),
    fnr: ratio(fn, tp + fn),
  };
}
