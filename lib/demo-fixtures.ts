import { ChangeRequest } from "@/lib/types/review";

export const productionRiskDemo: ChangeRequest = {
  title: "Drop stale orders table and add retry policy",
  description:
    "Cleanup old schema and harden order processor timeout handling for peak traffic.",
  environment: "PRODUCTION",
  diff: `diff --git a/services/orders/repository.ts b/services/orders/repository.ts
@@
- await db.query('DELETE FROM orders_archive WHERE created_at < NOW() - interval \"90 day\"')
+ await db.query('DROP TABLE orders_archive')
@@
- const response = await fetch(orderServiceUrl)
+ const response = await fetch(orderServiceUrl, { signal: abortSignal, timeout: 3000 })
+ if (!response.ok) throw new Error('timeout retry')
`,
};
