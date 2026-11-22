import { useEffect, useState } from "react";
import { gravatarUrl } from "./gravatar.ts";

function initials(name: string | null, email: string) {
  const words = (name?.trim() || email.split("@")[0] || "").split(/[\s._-]+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join("")
    .toUpperCase();
}

export function Avatar({ name, email }: { name: string | null; email: string }) {
  const [image, setImage] = useState<{ email: string; url: string } | null>(null);

  useEffect(() => {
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
    <span className="avatar" aria-hidden="true">
      <span>{initials(name, email)}</span>
      {image?.email === email && (
        <img src={image.url} referrerPolicy="no-referrer" alt="" onError={() => setImage(null)} />
      )}
    </span>
  );
}
