import { useEffect, useRef, useState } from "react";
import type { Output } from "../../api.ts";
import { DrawerSection } from "../../kit/drawer.tsx";
import { count, useBusyAction, WriteButton } from "../../kit/index.ts";
import { useOpMutation } from "../../query.ts";

const keepOpen = "Keep this open until it finishes.";

/** Records what Polar sold before Ownkey started listening, one page of orders at a time. */
export function PastSales({
  product,
  plans,
}: {
  product: Output<"products.get">;
  plans: Output<"plans.list">["plans"] | undefined;
}) {
  const importPage = useOpMutation("products.importPolarSales", {
    invalidates: ["products", "payments", "customers", "overview"],
  });
  const { busy, error, run } = useBusyAction();
  const [imported, setImported] = useState<number>();
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const connections = new Set(
    plans
      ?.filter((plan) => plan.product_id === product.id)
      .flatMap((plan) => plan.provider_prices)
      .filter((price) => price.external_product_id !== null)
      .map((price) => price.connection_id),
  );
  if (connections.size === 0) return null;

  async function importAll() {
    let total = 0;
    setImported(0);
    await run(async () => {
      for (const connection of connections) {
        let page: number | null = 1;
        while (page !== null && !closed.current) {
          const result: Output<"products.importPolarSales"> = await importPage.mutateAsync({
            product: product.id,
            connection,
            page,
          });
          total += result.imported;
          setImported(total);
          page = result.next_page;
        }
      }
    });
  }

  return (
    <DrawerSection id="product-past-sales">
      <div className="mb-2 flex items-center justify-between gap-4">
        <h2 className="text-[15px] font-medium">Past sales</h2>
        <WriteButton size="sm" busy={busy} busyLabel="Importing…" onClick={() => void importAll()}>
          Import from Polar
        </WriteButton>
      </div>
      <p className="text-muted" role="status">
        {imported === undefined
          ? "Add the orders Polar took before you connected it. You get no notifications for them."
          : imported > 0
            ? `${count(imported, "sale")} imported${busy ? ` so far. ${keepOpen}` : "."}`
            : busy
              ? `Reading orders from Polar. ${keepOpen}`
              : error
                ? "No sales imported."
                : "Every Polar order is already here."}
      </p>
      {error ? (
        <p className="ok-error mt-2 wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
    </DrawerSection>
  );
}
