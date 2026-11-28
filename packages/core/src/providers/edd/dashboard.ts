import type { ProviderAdapter } from "../adapter";

export const eddDashboardLinks: NonNullable<ProviderAdapter["dashboardLinks"]> = {
  order: ({ storeSlug }, id) =>
    storeSlug === null
      ? null
      : `https://${storeSlug}/wp-admin/edit.php?${new URLSearchParams({
          post_type: "download",
          page: "edd-payment-history",
          view: "view-order-details",
          id,
        })}`,
};
