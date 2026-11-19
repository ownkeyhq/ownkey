export function InclusivePriceWarning() {
  return (
    <p className="notice warn small" role="status">
      Ownkey recorded a tax-inclusive default for this Polar account. If inclusive tax applies to a
      checkout, tax comes out of the price and you may receive less than the price you set.
    </p>
  );
}
