export const paymentKind = { new: "New purchase", renewal: "Renewal", upgrade: "Upgrade" };

export function PaymentKindLabel({ kind }: { kind: keyof typeof paymentKind }) {
  return (
    <span data-payment-kind={kind} className="text-[13px] font-normal text-muted">
      {paymentKind[kind]}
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
