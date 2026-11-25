import { Truncate } from "../../kit/index.ts";

export const paymentKind = { new: "New purchase", renewal: "Renewal", upgrade: "Upgrade" };

export function PaymentProductNames({ products }: { products: readonly { name: string }[] }) {
  const names = products.length
    ? products.map(({ name }) => name).join(", ")
    : "No product recorded";
  return (
    <Truncate className="max-[760px]:line-clamp-2 max-[760px]:wrap-anywhere max-[760px]:whitespace-normal">
      {names}
    </Truncate>
  );
}
