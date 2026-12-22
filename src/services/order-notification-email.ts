import { env } from "../config/env";

const BRAND_GREEN = "#043D2D";
const BRAND_GOLD = "#C49A38";
const IVORY = "#FAF7F0";
const BORDER = "#E7E1D6";
const TEXT = "#2B2B2B";
const MUTED = "#6B6B6B";
const STORE_TIMEZONE = "America/Edmonton";

type Address = {
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  province?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
};

export type OrderEmailSource = {
  _id: unknown;
  orderNumber: string;
  createdAt?: Date | string | null;
  paidAt?: Date | string | null;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  items: Array<{
    productName: string;
    sku: string;
    options?: {
      size?: string | null;
      colour?: string | null;
      material?: string | null;
      other?: string | null;
    } | null;
    unitPriceCents: number;
    quantity: number;
    lineTotalCents: number;
    imageUrl?: string | null;
  }>;
  totals: {
    subtotalCents: number;
    discountCents: number;
    shippingCents: number;
    taxCents: number;
    totalCents: number;
    currency: string;
  };
  taxBreakdown?: Array<{
    name?: string | null;
    rateBps?: number | null;
    amountCents?: number | null;
  }> | null;
  couponCode?: string | null;
  billingAddress?: Address | null;
  shippingAddress?: Address | null;
  shippingMethod: string;
  shippingSnapshot?: { methodName?: string | null; etaLabel?: string | null } | null;
  deliveryInstructions?: string | null;
  customerNotes?: string | null;
  paymentStatus: string;
  fulfillmentStatus: string;
  paymentMethodLabel?: string | null;
  paymentReference?: string | null;
  stripePaymentIntentId?: string | null;
};

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatCad(cents: number) {
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "CAD",
  }).format((cents ?? 0) / 100);
}

export function formatEdmontonDateTime(value: Date | string | null | undefined) {
  const date = value ? new Date(value) : new Date();
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: STORE_TIMEZONE,
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(date);
}

export function humanize(value: string | null | undefined) {
  if (!value) return "—";
  const text = value.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function deliveryMethodLabel(order: Pick<OrderEmailSource, "shippingMethod" | "shippingSnapshot">) {
  if (order.shippingSnapshot?.methodName) {
    return order.shippingSnapshot.etaLabel
      ? `${order.shippingSnapshot.methodName} (${order.shippingSnapshot.etaLabel})`
      : order.shippingSnapshot.methodName;
  }
  switch (order.shippingMethod) {
    case "local_pickup":
      return "Local pickup — Edmonton boutique";
    case "express":
      return "Express shipping";
    case "standard":
      return "Standard shipping";
    default:
      return humanize(order.shippingMethod);
  }
}

/** Resolve stored image paths to absolute URLs email clients can load. */
export function absoluteImageUrl(url: string | null | undefined) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  const path = url.startsWith("/") ? url : `/${url}`;
  const base = path.startsWith("/uploads/")
    ? env.API_BASE_URL
    : env.EMAIL_ASSET_BASE_URL ?? env.WEB_ORIGIN;
  return `${base.replace(/\/$/, "")}${path}`;
}

export function emailLogoUrl() {
  const base = env.EMAIL_ASSET_BASE_URL ?? env.WEB_ORIGIN;
  return `${base.replace(/\/$/, "")}/brand/email-logo.png`;
}

export function adminOrderUrl(orderId: string) {
  return `${env.ADMIN_PANEL_URL.replace(/\/$/, "")}/admin/orders/${encodeURIComponent(orderId)}`;
}

const ADDRESS_KEYS = [
  "firstName",
  "lastName",
  "line1",
  "line2",
  "city",
  "province",
  "postalCode",
  "country",
] as const;

export function addressesDiffer(a?: Address | null, b?: Address | null) {
  if (!a || !b) return false;
  return ADDRESS_KEYS.some(
    (key) =>
      String(a[key] ?? "").trim().toLowerCase() !==
      String(b[key] ?? "").trim().toLowerCase()
  );
}

function addressLines(address?: Address | null) {
  if (!address) return ["—"];
  const name = [address.firstName, address.lastName].filter(Boolean).join(" ");
  const region = [address.city, address.province].filter(Boolean).join(", ");
  return [
    name,
    address.company,
    address.line1,
    address.line2,
    [region, address.postalCode].filter(Boolean).join(" "),
    address.country,
    address.phone ? `Phone: ${address.phone}` : null,
  ].filter((line): line is string => Boolean(line && String(line).trim()));
}

function sectionTitle(title: string) {
  return `
  <tr>
    <td style="padding:28px 32px 10px;" class="px">
      <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:${BRAND_GOLD};">${escapeHtml(title)}</p>
    </td>
  </tr>`;
}

function keyValueRows(rows: Array<[string, string | null | undefined]>) {
  return rows
    .filter(([, value]) => value !== undefined)
    .map(
      ([label, value], index, list) => `
          <tr>
            <td valign="top" width="38%" style="padding:9px 0;${index < list.length - 1 ? `border-bottom:1px solid ${BORDER};` : ""}font-family:Arial,Helvetica,sans-serif;font-size:13px;color:${MUTED};">${escapeHtml(label)}</td>
            <td valign="top" style="padding:9px 0;${index < list.length - 1 ? `border-bottom:1px solid ${BORDER};` : ""}font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${TEXT};word-break:break-word;">${value ? value : "—"}</td>
          </tr>`
    )
    .join("");
}

function card(inner: string) {
  return `
  <tr>
    <td style="padding:0 32px;" class="px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${BORDER};border-radius:6px;background:#FFFFFF;">
        <tr>
          <td style="padding:6px 18px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
              ${inner}
            </table>
          </td>
        </tr>
      </table>
    </td>
  </tr>`;
}

function addressBlock(title: string, address?: Address | null, extra?: string) {
  const lines = addressLines(address)
    .map((line) => escapeHtml(line))
    .join("<br>");
  return `
    <p style="margin:0 0 6px;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:700;color:${BRAND_GREEN};">${escapeHtml(title)}</p>
    <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:${TEXT};">${lines}</p>
    ${extra ?? ""}`;
}

export function renderOwnerOrderNotification(
  order: OrderEmailSource,
  options: { storeName: string; storeAddress: string }
) {
  const orderId = String(order._id);
  const adminUrl = adminOrderUrl(orderId);
  const orderDate = formatEdmontonDateTime(order.createdAt);
  const paidDate = order.paidAt ? formatEdmontonDateTime(order.paidAt) : null;
  const isPaid = order.paymentStatus === "paid";
  const billingDiffers = addressesDiffer(order.shippingAddress, order.billingAddress);
  const paymentReference =
    order.paymentReference || order.stripePaymentIntentId || null;

  const subject = `New Order Received – #${order.orderNumber} | ONE OF A KIND FASHION`;

  const itemRows = order.items
    .map((item, index) => {
      const image = absoluteImageUrl(item.imageUrl);
      const size = item.options?.size?.trim();
      const colour = item.options?.colour?.trim();
      const extras = [item.options?.material, item.options?.other]
        .map((value) => value?.trim())
        .filter(Boolean)
        .join(" · ");
      const meta = [
        `SKU: ${escapeHtml(item.sku)}`,
        `Size: ${escapeHtml(size || "—")}`,
        `Colour: ${escapeHtml(colour || "—")}`,
      ].join("<br>");
      const border =
        index < order.items.length - 1 ? `border-bottom:1px solid ${BORDER};` : "";
      return `
            <tr>
              <td valign="top" style="padding:14px 0;${border}">
                <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                  <tr>
                    <td valign="top" width="76" style="width:76px;padding-right:14px;">
                      ${
                        image
                          ? `<img src="${escapeHtml(image)}" width="72" height="90" alt="${escapeHtml(item.productName)}" style="display:block;width:72px;height:90px;object-fit:cover;border:1px solid ${BORDER};border-radius:4px;background:${IVORY};">`
                          : `<div style="width:72px;height:90px;border:1px solid ${BORDER};border-radius:4px;background:${IVORY};font-family:Arial,Helvetica,sans-serif;font-size:10px;line-height:90px;text-align:center;color:${MUTED};">No image</div>`
                      }
                    </td>
                    <td valign="top" style="font-family:Arial,Helvetica,sans-serif;">
                      <p style="margin:0 0 6px;font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:1.35;color:${BRAND_GREEN};">${escapeHtml(item.productName)}</p>
                      <p style="margin:0;font-size:12px;line-height:1.6;color:${MUTED};">${meta}${extras ? `<br>${escapeHtml(extras)}` : ""}</p>
                    </td>
                  </tr>
                </table>
              </td>
              <td valign="top" align="center" class="hide-sm" style="padding:14px 6px;${border}font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${TEXT};white-space:nowrap;">${item.quantity}</td>
              <td valign="top" align="right" class="hide-sm" style="padding:14px 6px;${border}font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${TEXT};white-space:nowrap;">${formatCad(item.unitPriceCents)}</td>
              <td valign="top" align="right" style="padding:14px 0 14px 6px;${border}font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:${TEXT};white-space:nowrap;">
                ${formatCad(item.lineTotalCents)}
                <div class="show-sm" style="display:none;max-height:0;overflow:hidden;font-size:12px;font-weight:400;color:${MUTED};">${item.quantity} × ${formatCad(item.unitPriceCents)}</div>
              </td>
            </tr>`;
    })
    .join("");

  const taxRows = (order.taxBreakdown ?? [])
    .filter((row) => (row.amountCents ?? 0) > 0)
    .map(
      (row) =>
        [
          `${row.name ?? "Tax"}${row.rateBps ? ` (${(row.rateBps / 100).toFixed(row.rateBps % 100 ? 2 : 0)}%)` : ""}`,
          formatCad(row.amountCents ?? 0),
        ] as [string, string]
    );

  const summaryRows: Array<[string, string, boolean?]> = [
    ["Subtotal", formatCad(order.totals.subtotalCents)],
    ["Coupon code", order.couponCode ? escapeHtml(order.couponCode) : "None"],
    [
      "Discount",
      order.totals.discountCents > 0
        ? `−${formatCad(order.totals.discountCents)}`
        : formatCad(0),
    ],
    [
      "Shipping",
      order.totals.shippingCents > 0 ? formatCad(order.totals.shippingCents) : "Free",
    ],
    ...(taxRows.length > 0
      ? taxRows.map(([label, value]) => [escapeHtml(label), value] as [string, string])
      : ([["Taxes", formatCad(order.totals.taxCents)]] as Array<[string, string]>)),
    ["Order total (CAD)", formatCad(order.totals.totalCents), true],
    ["Amount paid", isPaid ? formatCad(order.totals.totalCents) : formatCad(0), true],
  ];

  const summaryHtml = summaryRows
    .map(
      ([label, value, strong]) => `
          <tr>
            <td style="padding:7px 0;font-family:Arial,Helvetica,sans-serif;font-size:${strong ? "15px" : "13px"};${strong ? `font-weight:700;color:${BRAND_GREEN};border-top:1px solid ${BORDER};padding-top:11px;` : `color:${MUTED};`}">${label}</td>
            <td align="right" style="padding:7px 0;font-family:Arial,Helvetica,sans-serif;font-size:${strong ? "15px" : "14px"};${strong ? `font-weight:700;color:${BRAND_GREEN};border-top:1px solid ${BORDER};padding-top:11px;` : `color:${TEXT};`}white-space:nowrap;">${value}</td>
          </tr>`
    )
    .join("");

  const deliveryExtra = `
    <p style="margin:12px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.6;color:${TEXT};">
      <strong style="color:${BRAND_GREEN};">Delivery method:</strong> ${escapeHtml(deliveryMethodLabel(order))}
      ${
        order.deliveryInstructions
          ? `<br><strong style="color:${BRAND_GREEN};">Delivery instructions:</strong> ${escapeHtml(order.deliveryInstructions)}`
          : ""
      }
    </p>`;

  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light only">
  <meta name="supported-color-schemes" content="light only">
  <title>${escapeHtml(subject)}</title>
  <style>
    @media only screen and (max-width: 620px) {
      .container { width: 100% !important; }
      .px { padding-left: 18px !important; padding-right: 18px !important; }
      .hide-sm { display: none !important; width: 0 !important; overflow: hidden !important; }
      .show-sm { display: block !important; max-height: none !important; overflow: visible !important; }
      .stack { display: block !important; width: 100% !important; padding: 0 0 16px 0 !important; }
      .btn a { display: block !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:${IVORY};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${IVORY};">
    Order #${escapeHtml(order.orderNumber)} · ${escapeHtml(order.customerName)} · ${formatCad(order.totals.totalCents)} CAD
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${IVORY};">
    <tr>
      <td align="center" style="padding:24px 10px;">
        <table role="presentation" class="container" width="640" cellpadding="0" cellspacing="0" border="0" style="width:640px;max-width:640px;background:#FFFFFF;border:1px solid ${BORDER};">

          <tr>
            <td align="center" style="background:${BRAND_GREEN};padding:26px 24px 22px;border-bottom:3px solid ${BRAND_GOLD};">
              <img src="${escapeHtml(emailLogoUrl())}" width="84" height="84" alt="${escapeHtml(options.storeName)}" style="display:block;width:84px;height:84px;margin:0 auto 10px;border:0;">
              <p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:11px;letter-spacing:0.22em;text-transform:uppercase;color:${BRAND_GOLD};">${escapeHtml(options.storeName)}</p>
              <h1 style="margin:10px 0 0;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:400;line-height:1.25;color:#FFFFFF;">New Order Received</h1>
              <p style="margin:8px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#D9E3DE;">Order #${escapeHtml(order.orderNumber)} · ${formatCad(order.totals.totalCents)} CAD</p>
            </td>
          </tr>

          <tr>
            <td align="center" style="padding:26px 32px 4px;" class="px">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" class="btn">
                <tr>
                  <td align="center" bgcolor="${BRAND_GREEN}" style="border-radius:4px;">
                    <a href="${escapeHtml(adminUrl)}" target="_blank" style="display:inline-block;padding:14px 28px;font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#FFFFFF;text-decoration:none;border-radius:4px;">View Order in Admin Panel</a>
                  </td>
                </tr>
              </table>
              <p style="margin:10px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:11px;color:${MUTED};">Admin sign-in required.</p>
            </td>
          </tr>

          ${sectionTitle("Order information")}
          ${card(
            keyValueRows([
              ["Order number", `<strong>#${escapeHtml(order.orderNumber)}</strong>`],
              ["Order date", `${escapeHtml(orderDate)}`],
              ...(paidDate ? ([["Paid at", escapeHtml(paidDate)]] as Array<[string, string]>) : []),
              ["Order status", escapeHtml(humanize(order.fulfillmentStatus))],
              [
                "Payment status",
                `<span style="color:${isPaid ? BRAND_GREEN : "#8B3A3A"};font-weight:700;">${escapeHtml(humanize(order.paymentStatus))}</span>`,
              ],
              ["Payment method", escapeHtml(order.paymentMethodLabel || "—")],
              ["Payment reference", paymentReference ? `<span style="font-family:'Courier New',monospace;font-size:12px;">${escapeHtml(paymentReference)}</span>` : "—"],
            ])
          )}

          ${sectionTitle("Customer")}
          ${card(
            keyValueRows([
              ["Full name", escapeHtml(order.customerName)],
              [
                "Email",
                `<a href="mailto:${escapeHtml(order.customerEmail)}" style="color:${BRAND_GREEN};text-decoration:underline;">${escapeHtml(order.customerEmail)}</a>`,
              ],
              [
                "Phone",
                order.customerPhone || order.shippingAddress?.phone
                  ? escapeHtml(order.customerPhone || order.shippingAddress?.phone)
                  : "Not provided",
              ],
            ])
          )}

          ${sectionTitle(billingDiffers ? "Shipping & billing" : "Shipping address")}
          <tr>
            <td style="padding:0 32px;" class="px">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${BORDER};border-radius:6px;background:#FFFFFF;">
                <tr>
                  <td valign="top" class="stack" width="${billingDiffers ? "50%" : "100%"}" style="padding:16px 18px;">
                    ${addressBlock("Ship to", order.shippingAddress, deliveryExtra)}
                  </td>
                  ${
                    billingDiffers
                      ? `<td valign="top" class="stack" width="50%" style="padding:16px 18px;border-left:1px solid ${BORDER};">
                    ${addressBlock("Bill to (different from shipping)", order.billingAddress)}
                  </td>`
                      : ""
                  }
                </tr>
                ${
                  billingDiffers
                    ? ""
                    : `<tr><td style="padding:0 18px 14px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:${MUTED};">Billing address is the same as shipping.</td></tr>`
                }
              </table>
            </td>
          </tr>

          ${sectionTitle(`Purchased products (${order.items.reduce((sum, item) => sum + item.quantity, 0)})`)}
          <tr>
            <td style="padding:0 32px;" class="px">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid ${BORDER};border-radius:6px;background:#FFFFFF;">
                <tr>
                  <td style="padding:4px 18px;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <th align="left" style="padding:12px 0 8px;border-bottom:1px solid ${BORDER};font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:${MUTED};">Product</th>
                        <th align="center" class="hide-sm" style="padding:12px 6px 8px;border-bottom:1px solid ${BORDER};font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:${MUTED};">Qty</th>
                        <th align="right" class="hide-sm" style="padding:12px 6px 8px;border-bottom:1px solid ${BORDER};font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:${MUTED};">Price</th>
                        <th align="right" style="padding:12px 0 8px 6px;border-bottom:1px solid ${BORDER};font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:${MUTED};">Total</th>
                      </tr>
                      ${itemRows}
                    </table>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          ${sectionTitle("Payment summary")}
          ${card(summaryHtml)}

          ${
            order.customerNotes
              ? `${sectionTitle("Customer notes")}
          ${card(`<tr><td style="padding:12px 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:${TEXT};">${escapeHtml(order.customerNotes).replace(/\n/g, "<br>")}</td></tr>`)}`
              : ""
          }

          <tr>
            <td align="center" style="padding:30px 32px 8px;" class="px">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" class="btn">
                <tr>
                  <td align="center" bgcolor="${BRAND_GREEN}" style="border-radius:4px;">
                    <a href="${escapeHtml(adminUrl)}" target="_blank" style="display:inline-block;padding:14px 28px;font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#FFFFFF;text-decoration:none;border-radius:4px;">View Order in Admin Panel</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td align="center" style="padding:26px 32px 28px;border-top:1px solid ${BORDER};" class="px">
              <p style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:14px;color:${BRAND_GREEN};">${escapeHtml(options.storeName)}</p>
              <p style="margin:6px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:${MUTED};">${escapeHtml(options.storeAddress)}</p>
              <p style="margin:10px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.6;color:#9A9A9A;">Automatic notification for a verified, paid order. Card details are never stored or emailed.</p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `New Order Received – #${order.orderNumber}`,
    "",
    `Order date: ${orderDate}`,
    `Order status: ${humanize(order.fulfillmentStatus)}`,
    `Payment status: ${humanize(order.paymentStatus)}`,
    `Payment method: ${order.paymentMethodLabel || "—"}`,
    `Payment reference: ${paymentReference || "—"}`,
    "",
    `Customer: ${order.customerName} <${order.customerEmail}>`,
    `Phone: ${order.customerPhone || order.shippingAddress?.phone || "Not provided"}`,
    "",
    "Ship to:",
    ...addressLines(order.shippingAddress),
    `Delivery method: ${deliveryMethodLabel(order)}`,
    ...(order.deliveryInstructions
      ? [`Delivery instructions: ${order.deliveryInstructions}`]
      : []),
    ...(billingDiffers ? ["", "Bill to:", ...addressLines(order.billingAddress)] : []),
    "",
    "Items:",
    ...order.items.map(
      (item) =>
        `- ${item.productName} | SKU ${item.sku} | Size ${item.options?.size || "—"} | Colour ${item.options?.colour || "—"} | ${item.quantity} × ${formatCad(item.unitPriceCents)} = ${formatCad(item.lineTotalCents)}`
    ),
    "",
    `Subtotal: ${formatCad(order.totals.subtotalCents)}`,
    `Coupon: ${order.couponCode || "None"}`,
    `Discount: ${formatCad(order.totals.discountCents)}`,
    `Shipping: ${formatCad(order.totals.shippingCents)}`,
    `Taxes: ${formatCad(order.totals.taxCents)}`,
    `Total (CAD): ${formatCad(order.totals.totalCents)}`,
    `Amount paid: ${isPaid ? formatCad(order.totals.totalCents) : formatCad(0)}`,
    "",
    `View in admin: ${adminUrl}`,
  ].join("\n");

  return { subject, html, text };
}
