import type { ReactNode } from "react";
import { SiteFavicon } from "./SiteFavicon.tsx";
import "./site-row.css";

export function SiteRow({
  className,
  site,
  label,
  labelId,
  detail,
  trailing,
  children,
}: {
  className: string;
  site: string;
  label: ReactNode;
  labelId?: string;
  detail: ReactNode;
  trailing: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className={`site-row ${className}`}>
      <div className="site-row-body">
        <SiteFavicon site={site} />
        <div className="site-row-text">
          <p id={labelId}>{label}</p>
          <p className="site-row-detail">{detail}</p>
        </div>
        <div className="site-row-trailing">{trailing}</div>
      </div>
      {children}
    </li>
  );
}
