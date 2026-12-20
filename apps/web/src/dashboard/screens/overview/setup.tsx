import { Link } from "@tanstack/react-router";
import { Button } from "../../components/ui/button.tsx";
import { Status } from "../../kit/index.ts";

const steps = [
  {
    title: "Add a brand",
    text: "The name buyers see in emails and on the account page.",
    action: "Add brand",
    to: "/settings/brands",
  },
  {
    title: "Connect a payment provider",
    text: "New purchases go through Polar, Paddle Billing or Stripe. Paddle Classic only renews subscriptions you already have.",
    action: "Add connection",
    to: "/settings/connections",
  },
  {
    title: "Create a product",
    text: "Moving from Lemon Squeezy? Use the product name from there and let the import add its plans. Otherwise add plans and publish the first release.",
    action: "Create product",
    to: "/products",
  },
  {
    title: "Import from your old store",
    text: "Bring customers, keys and payments from Lemon Squeezy or EDD into the products you created. Skip it if you are starting fresh.",
    action: "Open imports",
    to: "/settings/imports",
  },
] as const;

export function Setup({ done }: { done: ReadonlySet<(typeof steps)[number]["to"]> }) {
  return (
    <>
      <ol className="divide-y divide-border">
        {steps.map(({ title, text, action, to }, index) => (
          <li
            key={to}
            className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 py-(--row-pad) max-[760px]:grid-cols-[auto_minmax(0,1fr)]"
          >
            <span aria-hidden="true" className="self-start text-muted tabular-nums">
              {index + 1}
            </span>
            <div>
              <p className="font-medium">{title}</p>
              <p className="text-muted">{text}</p>
            </div>
            <div className="max-[760px]:col-start-2">
              {done.has(to) ? (
                <Status tone="ok">Done</Status>
              ) : (
                <Button variant="secondary" asChild>
                  <Link to={to}>{action}</Link>
                </Button>
              )}
            </div>
          </li>
        ))}
      </ol>
      <p className="ok-text-links mt-4 text-muted">
        The{" "}
        <a
          href="https://ownkey.dev/docs/quickstart-3xspn"
          target="_blank"
          rel="noopener noreferrer"
        >
          quickstart
        </a>{" "}
        walks through each step up to a working license key.
      </p>
    </>
  );
}
