import { type ReactNode, useEffect, useRef } from "react";
import { errorText } from "../../shared/errors.ts";
import { Button } from "./button.tsx";
import { Updating } from "./updating.tsx";

/** The loaded rows of a paged list and the button that adds the next page. */
export function ListPages({
  list,
  more = "Load more",
  size,
  children,
}: {
  list: {
    isPlaceholderData: boolean;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    error: Error | null;
    fetchNextPage: (options: { cancelRefetch: boolean }) => unknown;
    prefetchNextPage: () => void;
  };
  more?: string;
  size?: "sm";
  children: ReactNode;
}) {
  const footer = useRef<HTMLDivElement>(null);
  const { prefetchNextPage } = list;
  const prefetch = useRef(prefetchNextPage);
  useEffect(() => {
    prefetch.current = prefetchNextPage;
  });
  const waiting = list.hasNextPage && !list.isPlaceholderData && !list.isFetchingNextPage;

  useEffect(() => {
    if (!waiting || !footer.current) return;
    const seen = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) prefetch.current();
    });
    seen.observe(footer.current);
    return () => seen.disconnect();
  }, [waiting]);

  return (
    <Updating active={list.isPlaceholderData}>
      {children}
      {list.hasNextPage ? (
        <div ref={footer} className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            {...(size && { size })}
            busy={list.isFetchingNextPage}
            busyLabel="Loading…"
            onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
          >
            {more}
          </Button>
          {list.isFetchNextPageError ? (
            <p className="ok-error wrap-anywhere" role="alert">
              {errorText(list.error)}
            </p>
          ) : null}
        </div>
      ) : null}
    </Updating>
  );
}
