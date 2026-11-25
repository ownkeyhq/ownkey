export function Skeleton({ label }: { label: string }) {
  return (
    <span role="status" className="ok-skeleton">
      <span className="sr-only">{label}</span>
      <span className="ok-skeleton-lines" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
    </span>
  );
}
