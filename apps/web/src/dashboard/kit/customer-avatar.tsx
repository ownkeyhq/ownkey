import type { CSSProperties } from "react";
import { Avatar } from "../../shared/Avatar.tsx";
import { Country } from "./country.tsx";

export function CustomerAvatar({
  name,
  email,
  country,
  size,
  className,
  decorative,
}: {
  name: string | null;
  email: string | null;
  country: string | null;
  size: number;
  className?: string;
  decorative?: boolean;
}) {
  return (
    <span
      className={`ok-customer-avatar flex shrink-0 items-center${className ? ` ${className}` : ""}`}
      style={{ "--flag-size": `${size}px` } as CSSProperties}
      aria-hidden={decorative}
    >
      <Avatar name={name} email={email} size={size} />
      <Country code={country} compact size={size} />
    </span>
  );
}
