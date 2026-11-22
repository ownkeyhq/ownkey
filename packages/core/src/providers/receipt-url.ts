import { z } from "zod";

export const receiptUrl = z.url({ protocol: /^https$/, normalize: true });
export const optionalReceiptUrl = receiptUrl.optional().catch(undefined);
