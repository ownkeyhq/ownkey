import { Globe2 } from "lucide-react";
import { useState } from "react";
import { siteFaviconPath } from "./site-favicon.ts";

export function SiteFavicon({ site }: { site: string }) {
  const src = siteFaviconPath(site);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  return (
    <span className="site-favicon" aria-hidden="true">
      <Globe2 size={14} strokeWidth={1.5} />
      {src && src !== failedSrc ? (
        <img
          src={src}
          alt=""
          width={16}
          height={16}
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      ) : null}
    </span>
  );
}
