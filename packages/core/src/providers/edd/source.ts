import { z } from "zod";

const id = z.string().regex(/^[1-9][0-9]*$/);
const integer = z.string().regex(/^-?[0-9]+$/);
const reference = z
  .string()
  .regex(/^[0-9]*$/)
  .nullable();
const amount = z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/);
const date = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/);
const text = z.string();
const flag = z.enum(["0", "1"]);
export const eddCustomerDate = z.iso.date().refine((value) => !value.startsWith("0000-"));

function uniqueRows<Schema extends z.ZodType<{ id: string }>>(schema: Schema) {
  return z.array(schema).superRefine((rows, context) => {
    const seen = new Set<string>();
    for (const [index, row] of rows.entries()) {
      if (seen.has(row.id)) {
        context.addIssue({ code: "custom", path: [index, "id"], message: "Duplicate source ID" });
      }
      seen.add(row.id);
    }
  });
}

function checkParents<Field extends string>(
  rows: readonly Record<Field, string>[],
  parents: readonly { id: string }[],
  collection: string,
  field: Field,
  context: z.RefinementCtx,
) {
  const ids = new Set(parents.map((parent) => parent.id));
  for (const [index, row] of rows.entries()) {
    if (!ids.has(row[field])) {
      context.addIssue({
        code: "custom",
        path: [collection, index, field],
        message: "Missing source row",
      });
    }
  }
}

const metadata = {
  id,
  meta_key: text.nullable(),
  meta_value: text.nullable(),
};

const orderAmounts = {
  subtotal: amount,
  discount: amount,
  tax: amount,
  total: amount,
};

const eddExport = z
  .strictObject({
    format: z.literal("ownkey.edd"),
    version: z.literal(1),
    source: z.strictObject({
      home: text.min(1),
      timezone: text.min(1),
      edd_version: text.nullable(),
      software_licensing_version: text.nullable(),
    }),
    licenses: uniqueRows(
      z.strictObject({
        id,
        license_key: text.regex(/^[0-9a-fA-F]{32}$/),
        status: text,
        download_id: reference,
        price_id: reference,
        payment_id: reference,
        cart_index: integer,
        date_created: date,
        expiration: integer.nullable(),
        parent: reference,
        customer_id: reference,
        user_id: reference,
        activation_limit: integer.nullable(),
      }),
    ),
    license_meta: uniqueRows(z.strictObject({ ...metadata, license_id: id })),
    activations: uniqueRows(
      z.strictObject({ id, license_id: id, site_name: text, activated: flag, is_local: flag }),
    ),
    customers: uniqueRows(
      z.strictObject({
        id,
        user_id: reference,
        email: text,
        name: text,
        created_on: eddCustomerDate.nullish(),
      }),
    ),
    orders: uniqueRows(
      z.strictObject({
        id,
        parent: reference,
        order_number: text,
        type: text,
        status: text,
        customer_id: reference,
        email: text,
        gateway: text,
        mode: text,
        currency: text,
        ...orderAmounts,
        date_created: date,
        date_completed: date.nullable(),
      }),
    ),
    order_items: uniqueRows(
      z.strictObject({
        id,
        order_id: id,
        product_id: reference,
        product_name: text,
        price_id: reference,
        cart_index: integer,
        type: text,
        status: text,
        quantity: integer,
        ...orderAmounts,
      }),
    ),
    order_meta: uniqueRows(z.strictObject({ ...metadata, order_id: id })),
    order_item_meta: uniqueRows(z.strictObject({ ...metadata, order_item_id: id })),
    transactions: uniqueRows(
      z.strictObject({
        id,
        order_id: id,
        transaction_id: text,
        gateway: text,
        status: text,
        total: amount,
        date_created: date.nullable(),
      }),
    ),
    subscriptions: uniqueRows(
      z.strictObject({
        id,
        customer_id: reference,
        product_id: reference,
        parent_payment_id: reference,
        profile_id: text.nullable(),
        gateway: text.nullable(),
        status: text.nullable(),
        period: text.nullable(),
        bill_times: integer.nullable(),
        initial_amount: amount.or(z.literal("")).nullable(),
        recurring_amount: amount.or(z.literal("")).nullable(),
        created: date.nullable(),
        expiration: date.nullable(),
        price_id: reference,
        currency: text.nullable(),
        transaction_id: text.nullable(),
        recurring_tax_amount: amount.or(z.literal("")).nullable(),
      }),
    ).nullable(),
  })
  .superRefine((data, context) => {
    checkParents(data.license_meta, data.licenses, "license_meta", "license_id", context);
    checkParents(data.activations, data.licenses, "activations", "license_id", context);
    checkParents(data.order_items, data.orders, "order_items", "order_id", context);
    checkParents(data.order_meta, data.orders, "order_meta", "order_id", context);
    checkParents(data.transactions, data.orders, "transactions", "order_id", context);
    checkParents(
      data.order_item_meta,
      data.order_items,
      "order_item_meta",
      "order_item_id",
      context,
    );
  });

export type EddExport = z.output<typeof eddExport>;

export function parseEddExport(json: string): EddExport {
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch {
    throw new Error("Invalid EDD export JSON");
  }

  const parsed = eddExport.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".");
    throw new Error(field ? `Invalid EDD export at ${field}` : "Invalid EDD export");
  }
  return parsed.data;
}
