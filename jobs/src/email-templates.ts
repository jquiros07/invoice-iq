interface InvoiceInsights {
  category: string;
  summary: string;
  anomalies: string[];
  keyInsights: string[];
}

const base = (accentColor: string, headerText: string, content: string): string => `
<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f8fafc;padding:40px 16px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.1);">

        <!-- Header -->
        <tr>
          <td style="background-color:${accentColor};padding:32px;text-align:center;">
            <p style="margin:0;font-size:13px;font-weight:600;letter-spacing:0.1em;color:rgba(255,255,255,0.8);text-transform:uppercase;">Invoice IQ</p>
            <h1 style="margin:8px 0 0;font-size:24px;font-weight:700;color:#ffffff;">${headerText}</h1>
          </td>
        </tr>

        <!-- Content -->
        <tr>
          <td style="padding:32px;">
            ${content}
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="padding:24px 32px;border-top:1px solid #f1f5f9;text-align:center;">
            <p style="margin:0;font-size:12px;color:#94a3b8;">This is an automated message from Invoice IQ. Please do not reply.</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

const badge = (text: string, color: string, bg: string): string =>
  `<span style="display:inline-block;padding:4px 12px;border-radius:9999px;font-size:12px;font-weight:600;color:${color};background-color:${bg};">${text}</span>`;

const section = (title: string, children: string): string => `
  <div style="margin-top:24px;">
    <p style="margin:0 0 10px;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#94a3b8;">${title}</p>
    ${children}
  </div>`;

const bulletList = (items: string[]): string =>
  `<ul style="margin:0;padding:0;list-style:none;">
    ${items.map(i => `<li style="display:flex;align-items:flex-start;gap:8px;padding:6px 0;font-size:14px;color:#475569;border-bottom:1px solid #f8fafc;">
      <span style="color:#94a3b8;margin-top:1px;">›</span><span>${i}</span>
    </li>`).join('')}
  </ul>`;

export const successTemplate = (invoiceId: string, insights: InvoiceInsights): string => {
  const anomaliesSection = insights.anomalies.length
    ? section('⚠️ Anomalies Detected', bulletList(insights.anomalies))
    : `<div style="margin-top:24px;padding:12px 16px;background:#f0fdf4;border-radius:8px;border-left:3px solid #22c55e;">
        <p style="margin:0;font-size:14px;color:#16a34a;">✓ No anomalies detected</p>
      </div>`;

  const content = `
    <p style="margin:0;font-size:15px;color:#64748b;">Your invoice has been processed and analyzed successfully.</p>

    ${section('Invoice ID',
      `<p style="margin:0;font-size:14px;font-weight:600;color:#0f172a;font-family:monospace;background:#f8fafc;padding:8px 12px;border-radius:6px;">${invoiceId}</p>`
    )}

    ${section('Category', badge(insights.category, '#0369a1', '#e0f2fe'))}

    ${section('Summary',
      `<p style="margin:0;font-size:14px;color:#334155;line-height:1.6;">${insights.summary}</p>`
    )}

    ${section('Key Insights', bulletList(insights.keyInsights))}

    ${anomaliesSection}
  `;

  return base('#0ea5e9', 'Invoice Processed ✓', content);
};

export const failureTemplate = (invoiceId: string, reason: string): string => {
  const content = `
    <p style="margin:0;font-size:15px;color:#64748b;">We were unable to process your invoice. Please review the details below.</p>

    ${section('Invoice ID',
      `<p style="margin:0;font-size:14px;font-weight:600;color:#0f172a;font-family:monospace;background:#f8fafc;padding:8px 12px;border-radius:6px;">${invoiceId}</p>`
    )}

    ${section('Reason',
      `<div style="padding:16px;background:#fef2f2;border-radius:8px;border-left:3px solid #ef4444;">
        <p style="margin:0;font-size:14px;color:#b91c1c;">${reason}</p>
      </div>`
    )}

    <div style="margin-top:32px;padding:16px;background:#f8fafc;border-radius:8px;text-align:center;">
      <p style="margin:0;font-size:13px;color:#64748b;">Please check your file and try again. If the issue persists, contact support.</p>
    </div>
  `;

  return base('#ef4444', 'Processing Failed', content);
};
