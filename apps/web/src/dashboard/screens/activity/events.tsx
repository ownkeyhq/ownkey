import { Empty, Page } from "../../kit/index.ts";
import { ActivityTabs } from "../../shell/activity-tabs.tsx";

export function Events() {
  return (
    <Page title="Activity" actions={<ActivityTabs />}>
      <Empty title="No events yet." />
    </Page>
  );
}
