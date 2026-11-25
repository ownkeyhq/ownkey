import { type CSSProperties, useEffect, useState } from "react";
import { gravatarUrl } from "./gravatar.ts";

function marble(seed: string) {
  let hash = 2166136261;
  for (const character of seed.trim().toLowerCase()) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16777619);
  }
  const angle = (hash >>> 0) % 360;
  const hue = ((hash >>> 8) % 9) * 40;
  return {
    "--marble-angle": `${angle}deg`,
    "--marble-hue": hue,
  } as CSSProperties;
}

export function Avatar({
  name,
  email,
  size = 36,
}: {
  name: string | null;
  email: string | null;
  size?: number;
}) {
  const [image, setImage] = useState<{ email: string; url: string } | null>(null);

  useEffect(() => {
    if (!email) return;
    let current = true;
    void gravatarUrl(email).then(
      (url) => {
        if (current) setImage({ email, url });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [email]);

  return (
    <span
      className="avatar"
      style={{ width: size, height: size, ...marble(email || name || "customer") }}
      aria-hidden="true"
    >
      {image && image.email === email && (
        <img
          src={image.url}
          referrerPolicy="no-referrer"
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          onError={() => setImage(null)}
        />
      )}
    </span>
  );
}
