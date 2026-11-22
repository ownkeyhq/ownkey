export async function hasHistoricalPaddleAdjustments(d1: D1Database): Promise<boolean> {
  return (
    (await d1
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .bind("historical_paddle_adjustments")
      .first()) !== null
  );
}
