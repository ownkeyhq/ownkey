export const paymentKind = { new: "New purchase", renewal: "Renewal", upgrade: "Upgrade" };

const paymentKindTone = { new: "bg-ok", renewal: "bg-chart", upgrade: "bg-warn" };

export function PaymentKindDot({ kind }: { kind: keyof typeof paymentKind }) {
  const label = paymentKind[kind];
  return (
    <span
      data-payment-kind={kind}
      data-row-tooltip
      className="group/kind relative inline-flex h-[1.5em] shrink-0 items-center"
    >
      <span aria-hidden="true" className={`size-1.5 rounded-full ${paymentKindTone[kind]}`} />
      <span className="sr-only">{label}</span>
      <span
        aria-hidden="true"
        className="invisible pointer-events-none absolute left-0 top-full z-10 mt-1 whitespace-nowrap rounded-input bg-frame px-2 py-1 text-[13px] font-normal text-fg shadow-raised-md group-hover/kind:visible [tr:has(.ok-row-link:focus-visible)_&]:visible group-focus-within/payment:visible"
      >
        {label}
      </span>
    </span>
  );
}

export function PaymentProductNames({ products }: { products: readonly { name: string }[] }) {
  const names = products.length
    ? products.map(({ name }) => name).join(", ")
    : "No product recorded";
  return (
    <span
      data-row-tooltip
      title={names}
      className="block min-w-0 truncate max-[760px]:line-clamp-2 max-[760px]:wrap-anywhere max-[760px]:whitespace-normal"
    >
      {names}
    </span>
  );
}
