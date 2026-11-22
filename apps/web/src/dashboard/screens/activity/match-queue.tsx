import { Empty, Page } from "../../kit/index.ts";
import { ActivityTabs } from "../../shell/activity-tabs.tsx";

export function MatchQueue() {
  return (
    <Page title="Activity" actions={<ActivityTabs />}>
      <Empty title="No match items yet." />
    </Page>
  );
}
