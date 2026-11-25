export function ProductLogo({ url }: { url: string | null | undefined }) {
  return url ? (
    <img
      key={url}
      className="product-logo"
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      width={28}
      height={28}
      onError={(event) => {
        event.currentTarget.hidden = true;
      }}
    />
  ) : null;
}
