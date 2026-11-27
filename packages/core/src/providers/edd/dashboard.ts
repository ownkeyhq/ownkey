import type { ProviderAdapter } from "../adapter";

export const eddDashboardLinks: NonNullable<ProviderAdapter["dashboardLinks"]> = {
  order: ({ brandDomain }, id) =>
    brandDomain === null
      ? null
      : `https://${brandDomain}/wp-admin/edit.php?${new URLSearchParams({
          post_type: "download",
          page: "edd-payment-history",
          view: "view-order-details",
          id,
        })}`,
};
