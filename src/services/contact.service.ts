import { z } from "zod";
import { env } from "../config/env";
import { getStoreSettings } from "./admin-settings.service";
import { sendMail } from "./mail.transport";
import { AppError } from "../utils/app-error";

export const contactMessageSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  email: z.string().trim().email("Enter a valid email").max(254),
  phone: z.string().trim().max(40).optional().or(z.literal("")),
  message: z.string().trim().min(1, "Message is required").max(4000),
});

export type ContactMessageInput = z.infer<typeof contactMessageSchema>;

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function resolveInbox(storeEmail: string) {
  const fromMatch = env.EMAIL_FROM?.match(/<([^>]+)>/);
  const fromAddress = fromMatch?.[1]?.trim() || env.EMAIL_FROM?.trim();
  return (
    storeEmail?.trim() ||
    env.SMTP_USER?.trim() ||
    fromAddress ||
    "oneofakindfashion11@gmail.com"
  );
}

function formatBoutiqueAddress(settings: {
  addressLine1: string;
  city: string;
  province: string;
  country: string;
}) {
  return `${settings.addressLine1}, ${settings.city}, ${settings.province}, ${settings.country}`;
}

/** Table-based HTML for Gmail / Outlook — matches boutique brand mockup. */
function buildContactEnquiryHtml(input: {
  name: string;
  email: string;
  phone?: string;
  message: string;
  addressLine: string;
  storeName: string;
}) {
  const name = escapeHtml(input.name);
  const email = escapeHtml(input.email);
  const phone = input.phone ? escapeHtml(input.phone) : "";
  const message = escapeHtml(input.message).replace(/\n/g, "<br>");
  const address = escapeHtml(input.addressLine);
  const storeName = escapeHtml(input.storeName);

  const phoneRow = phone
    ? `
                  <tr>
                    <td style="padding:14px 0;border-bottom:1px solid #EDE7DC;">
                      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                        <tr>
                          <td width="44" valign="top" style="width:44px;padding-right:14px;">
                            <div style="width:36px;height:36px;line-height:36px;text-align:center;border:1.5px solid #B88A30;border-radius:50%;color:#B88A30;font-size:15px;">☎</div>
                          </td>
                          <td valign="middle" style="font-family:Arial,Helvetica,sans-serif;">
                            <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#003F2D;margin-bottom:4px;">Phone</div>
                            <div style="font-size:15px;color:#2A2A2A;line-height:1.4;">
                              <a href="tel:${phone.replace(/[^\d+]/g, "")}" style="color:#2A2A2A;text-decoration:none;">${phone}</a>
                            </div>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>`
    : "";

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light only" />
  <title>New Boutique Enquiry</title>
  <!--[if mso]>
  <style type="text/css">
    body, table, td { font-family: Georgia, serif !important; }
  </style>
  <![endif]-->
</head>
<body style="margin:0;padding:0;background-color:#EDE7DC;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">
    New boutique enquiry from ${name}
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#EDE7DC;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;background-color:#FAF7F0;border-collapse:collapse;">

          <!-- Header -->
          <tr>
            <td style="background-color:#003F2D;padding:36px 28px 28px;text-align:center;">
              <div style="font-size:28px;line-height:1;color:#B88A30;margin:0 0 10px;">❀</div>
              <div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;letter-spacing:0.08em;color:#F5E6C8;line-height:1.2;">
                ONE OF A KIND
              </div>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:10px auto 0;">
                <tr>
                  <td style="width:36px;border-top:1px solid #B88A30;font-size:0;line-height:0;">&nbsp;</td>
                  <td style="padding:0 10px;font-family:Arial,Helvetica,sans-serif;font-size:10px;letter-spacing:0.28em;color:#B88A30;text-transform:uppercase;">
                    Fashion
                  </td>
                  <td style="width:36px;border-top:1px solid #B88A30;font-size:0;line-height:0;">&nbsp;</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Gold wave / accent bar -->
          <tr>
            <td style="height:6px;line-height:6px;font-size:0;background-color:#B88A30;background-image:linear-gradient(90deg,#8B6914 0%,#D4AF37 45%,#B88A30 55%,#8B6914 100%);">&nbsp;</td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="background-color:#FAF7F0;padding:36px 28px 28px;text-align:center;">
              <div style="width:56px;height:56px;margin:0 auto 18px;line-height:56px;text-align:center;border:1.5px solid #B88A30;border-radius:50%;color:#B88A30;font-size:22px;background-color:#FFFFFF;">
                ✉
              </div>
              <h1 style="margin:0;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:28px;line-height:1.25;color:#003F2D;">
                New Boutique Enquiry
              </h1>
              <div style="margin:14px 0 12px;font-size:16px;color:#B88A30;line-height:1;">❀</div>
              <p style="margin:0 0 26px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#5A5A5A;">
                You have received a new enquiry from the website.
              </p>

              <!-- Details card -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#FFFFFF;border:1px solid #E5DFD4;border-radius:10px;">
                <tr>
                  <td style="padding:8px 22px 10px;text-align:left;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                      <tr>
                        <td style="padding:14px 0;border-bottom:1px solid #EDE7DC;">
                          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                            <tr>
                              <td width="44" valign="top" style="width:44px;padding-right:14px;">
                                <div style="width:36px;height:36px;line-height:36px;text-align:center;border:1.5px solid #B88A30;border-radius:50%;color:#B88A30;font-size:15px;">👤</div>
                              </td>
                              <td valign="middle" style="font-family:Arial,Helvetica,sans-serif;">
                                <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#003F2D;margin-bottom:4px;">Name</div>
                                <div style="font-size:15px;color:#2A2A2A;line-height:1.4;">${name}</div>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                      <tr>
                        <td style="padding:14px 0;border-bottom:1px solid #EDE7DC;">
                          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                            <tr>
                              <td width="44" valign="top" style="width:44px;padding-right:14px;">
                                <div style="width:36px;height:36px;line-height:36px;text-align:center;border:1.5px solid #B88A30;border-radius:50%;color:#B88A30;font-size:15px;">✉</div>
                              </td>
                              <td valign="middle" style="font-family:Arial,Helvetica,sans-serif;">
                                <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#003F2D;margin-bottom:4px;">Email</div>
                                <div style="font-size:15px;line-height:1.4;">
                                  <a href="mailto:${email}" style="color:#003F2D;text-decoration:underline;">${email}</a>
                                </div>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                      ${phoneRow}
                      <tr>
                        <td style="padding:14px 0 16px;">
                          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                            <tr>
                              <td width="44" valign="top" style="width:44px;padding-right:14px;">
                                <div style="width:36px;height:36px;line-height:36px;text-align:center;border:1.5px solid #B88A30;border-radius:50%;color:#B88A30;font-size:15px;">💬</div>
                              </td>
                              <td valign="top" style="font-family:Arial,Helvetica,sans-serif;">
                                <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#003F2D;margin-bottom:8px;">Message</div>
                                <div style="background-color:#F3F7F4;border:1px solid #DCE6E0;border-radius:6px;padding:12px 14px;font-size:15px;line-height:1.55;color:#2A2A2A;">
                                  ${message}
                                </div>
                              </td>
                            </tr>
                          </table>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>

              <p style="margin:22px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#8A8478;">
                Reply to this email to respond directly to the customer.
              </p>
            </td>
          </tr>

          <!-- Gold accent before footer -->
          <tr>
            <td style="height:6px;line-height:6px;font-size:0;background-color:#B88A30;background-image:linear-gradient(90deg,#8B6914 0%,#D4AF37 45%,#B88A30 55%,#8B6914 100%);">&nbsp;</td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#003F2D;padding:28px 24px 32px;text-align:center;">
              <div style="font-size:14px;color:#B88A30;margin:0 0 12px;line-height:1;">❀</div>
              <div style="font-family:Georgia,'Times New Roman',serif;font-style:italic;font-size:15px;letter-spacing:0.04em;color:#D4AF37;margin:0 0 10px;">
                ${storeName}
              </div>
              <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.55;color:#C9C2B4;">
                <span style="color:#B88A30;">📍</span>&nbsp;${address}
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendContactMessage(raw: ContactMessageInput) {
  const input = contactMessageSchema.parse(raw);
  const settings = await getStoreSettings();
  const inbox = resolveInbox(settings.email);

  const html = buildContactEnquiryHtml({
    name: input.name,
    email: input.email,
    phone: input.phone || undefined,
    message: input.message,
    addressLine: formatBoutiqueAddress(settings),
    storeName: settings.storeName || "ONE OF A KIND FASHION",
  });

  const result = await sendMail({
    to: inbox,
    replyTo: input.email,
    subject: `Boutique enquiry from ${input.name}`,
    html,
    logKey: "Contact form",
  });

  if (!result.sent) {
    if (result.reason === "EMAIL_NOT_CONFIGURED") {
      throw new AppError(
        503,
        "EMAIL_NOT_CONFIGURED",
        "Messaging is temporarily unavailable. Please call or email the boutique directly."
      );
    }
    throw new AppError(
      502,
      "EMAIL_PROVIDER_ERROR",
      "We could not send your message right now. Please try again or email us directly."
    );
  }

  return { delivered: true as const };
}
