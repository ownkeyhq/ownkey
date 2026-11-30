import type { ReportBasis } from "../../api.ts";
import { Select } from "../../kit/index.ts";

export const reportLabels = {
  sales: "Sales before tax",
  net: "Net revenue",
} satisfies Record<ReportBasis, string>;

export function ReportBasisSelect({
  basis,
  onChange,
}: {
  basis: ReportBasis;
  onChange: (basis: ReportBasis) => void;
}) {
  return (
    <Select
      label="Measure"
      value={basis}
      options={[
        { value: "sales", label: reportLabels.sales },
        { value: "net", label: reportLabels.net },
      ]}
      onChange={(value) => {
        if (value === "sales" || value === "net") onChange(value);
      }}
    />
  );
}
