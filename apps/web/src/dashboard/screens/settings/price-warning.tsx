export function PriceWarning() {
  return (
    <p
      className="mt-3 rounded-input border border-warn/35 px-3 py-2 text-[13px] text-warn"
      role="status"
    >
      Ownkey recorded a tax-inclusive default for this Polar account. If inclusive tax applies to a
      checkout, tax comes out of the price and you may receive less than the price you set.
    </p>
  );
}
