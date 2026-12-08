import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';

export interface QuoteItemInput {
  name: string;
  sku?: string;
  quantity: number;
  unitPrice: number;
}

export interface QuotePdfInput {
  quoteNumber: string;
  orderNumber?: string;
  customerName: string;
  customerPhone?: string;
  customerEmail?: string;
  customerCompany?: string;
  customerAddress?: string;
  advisorName?: string;
  advisorEmail?: string;
  branch?: string;
  currency: 'GYD' | 'USD';
  validDays: number;
  /** If true, unitPrice is pre-tax and +14% GST is added on top. Default false (catalog prices include 14% GST, matching D1364.pdf). */
  includeVat?: boolean;
  discount?: number;
  notes?: string;
  items: QuoteItemInput[];
}

const TAX_RATE = 0.14;

const RETURN_POLICY_TEXT =
  'In order to ascertain the source of the defect, all returns must undergo 24-48-hour testing. and is limited to 180-day manufacturing warranty. Item(s) returned within 7 days (with original packaging and showing no marks of abuse) are subject to a 15% restocking fee. All returns must be accompanied by an original receipt.';

const NON_RETURNABLE_TEXT =
  'Items that are damaged or abused (except manufactured defect) *Items that are missing accessories such as Cords, Cables, Buttons, Power supply, etc.';

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function formatMoney(amount: number, currency: string): string {
  const num = Number.isFinite(amount) ? amount : 0;
  return `${currency} ${num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function wrapPdfText(text: string, maxChars: number): string[] {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return [''];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    if ((current + ' ' + words[i]).length <= maxChars) {
      current += ' ' + words[i];
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

function guyanaFullDate(offsetDays = 0): string {
  const ms = Date.now() - 4 * 60 * 60 * 1000 + offsetDays * 86400 * 1000;
  const d = new Date(ms);
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function readPngDimensions(filePath: string): { width: number; height: number } | null {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
  } catch {
    // ignore
  }
  return null;
}

export async function buildOfficialQuotePdf(input: QuotePdfInput): Promise<{
  buffer: Buffer;
  subtotal: number;
  vatAmount: number;
  grandTotal: number;
}> {
  const currency = input.currency || 'GYD';
  const validDays = Math.max(1, Math.min(90, Math.round(input.validDays || 7)));
  const issueDate = guyanaFullDate(0);
  const validUntil = guyanaFullDate(validDays);
  const orderRef =
    input.orderNumber ||
    '#' + String(input.quoteNumber || 'Q1001').replace(/^QT-?/i, 'Q').slice(-6);

  // Compute raw gross/pre-tax amounts matching D1364.pdf (14% GST included by default unless includeVat=true adds +14%)
  const rawGrossSum = input.items.reduce((acc, it) => {
    const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
    const up = Math.max(0, Number(it.unitPrice) || 0);
    const grossUnit = input.includeVat ? round2(up * (1 + TAX_RATE)) : up;
    return acc + grossUnit * qty;
  }, 0);

  const rawDiscount = Math.max(0, Number(input.discount) || 0);
  const discRatio = rawGrossSum > 0 ? Math.min(1, rawDiscount / rawGrossSum) : 0;
  const discPctText = `${Math.round(discRatio * 100)}%`;

  const computedItems = input.items.map((it) => {
    const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
    const enteredUnit = Math.max(0, Number(it.unitPrice) || 0);

    const grossUnitBeforeDisc = input.includeVat ? round2(enteredUnit * (1 + TAX_RATE)) : enteredUnit;
    const unitExclBeforeDisc = input.includeVat ? round2(enteredUnit) : round2(enteredUnit / (1 + TAX_RATE));

    const grossLineAfterDisc = round2(grossUnitBeforeDisc * qty * (1 - discRatio));
    const netUnitExcl = round2(unitExclBeforeDisc * (1 - discRatio));
    const lineNetExcl = round2(grossLineAfterDisc / (1 + TAX_RATE));
    const lineTax = round2(grossLineAfterDisc - lineNetExcl);

    return {
      description: String(it.name || 'Product').trim(),
      sku: String(it.sku || '').trim(),
      qty,
      unitPriceExcl: unitExclBeforeDisc,
      netPriceExcl: netUnitExcl,
      discText: discPctText,
      taxPctText: '14.00%',
      taxAmount: lineTax,
      lineTotalExcl: lineNetExcl,
      lineGross: grossLineAfterDisc,
    };
  });

  const totalQty = computedItems.reduce((acc, it) => acc + it.qty, 0);
  const subtotalExcl = round2(computedItems.reduce((acc, it) => acc + it.lineTotalExcl, 0));
  const vatAmount = round2(computedItems.reduce((acc, it) => acc + it.taxAmount, 0));
  const grandTotal = round2(subtotalExcl + vatAmount);

  const logoPath = path.resolve(process.cwd(), 'public/dashboard/logo.png');
  const hasLogo = fs.existsSync(logoPath);
  const logoDims = hasLogo ? readPngDimensions(logoPath) || { width: 300, height: 100 } : null;

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margin: 0,
      bufferPages: true,
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const drawText = (
      txt: string,
      x: number,
      baselineTop: number,
      size = 8.5,
      bold = false,
      color = '#111827'
    ) => {
      doc
        .font(bold ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(size)
        .fillColor(color)
        .text(String(txt ?? ''), x, baselineTop - size * 0.78, { lineBreak: false });
    };

    const drawTextRight = (
      txt: string,
      rightX: number,
      baselineTop: number,
      size = 8.5,
      bold = false,
      color = '#111827'
    ) => {
      const s = String(txt ?? '');
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
      const w = doc.widthOfString(s);
      doc.text(s, Math.max(36, rightX - w), baselineTop - size * 0.78, { lineBreak: false });
    };

    const drawLine = (x1: number, y1: number, x2: number, y2: number, color = '#e5e7eb', lw = 0.6) => {
      doc.save().lineWidth(lw).strokeColor(color).moveTo(x1, y1).lineTo(x2, y2).stroke().restore();
    };

    const drawPageHeader = (isContinuation: boolean): number => {
      // Top-left title matching D1364.pdf
      drawText('Quotation', 40, 48, 22, true, '#111827');

      // 4-column metadata row under title
      drawText('Quotation', 40, 72, 7.8, true, '#6b7280');
      drawText('Order', 124, 72, 7.8, true, '#6b7280');
      drawText('Issue Date', 194, 72, 7.8, true, '#6b7280');
      drawText('Valid Until', 292, 72, 7.8, true, '#6b7280');

      drawLine(116, 63, 116, 90, '#e5e7eb', 0.6);
      drawLine(186, 63, 186, 90, '#e5e7eb', 0.6);
      drawLine(284, 63, 284, 90, '#e5e7eb', 0.6);

      drawText(input.quoteNumber, 40, 86, 8.5, false, '#111827');
      drawText(orderRef, 124, 86, 8.5, false, '#111827');
      drawText(issueDate, 194, 86, 8.5, false, '#111827');
      drawText(validUntil, 292, 86, 8.5, false, '#111827');

      // Top-right CTWT Logo ("CT WILLIAMS TECHNOLOGIES Inc. - Shaping the future today")
      if (hasLogo && logoDims) {
        const maxH = 54;
        const maxW = 175;
        let drawW = (logoDims.width / logoDims.height) * maxH;
        let drawH = maxH;
        if (drawW > maxW) {
          drawW = maxW;
          drawH = (logoDims.height / logoDims.width) * maxW;
        }
        const logoX = 572 - drawW;
        try {
          doc.rect(logoX, 26, drawW, drawH).fill('#ffffff');
          doc.image(logoPath, logoX, 26, { width: drawW, height: drawH });
        } catch {
          drawTextRight('CT WILLIAMS TECHNOLOGIES Inc.', 572, 46, 11, true, '#1e3a8a');
          drawTextRight('"Shaping the future today"', 572, 60, 8.5, false, '#475569');
        }
      } else {
        drawTextRight('CT WILLIAMS TECHNOLOGIES Inc.', 572, 46, 11, true, '#1e3a8a');
        drawTextRight('"Shaping the future today"', 572, 60, 8.5, false, '#475569');
      }

      if (isContinuation) {
        drawLine(40, 102, 572, 102, '#e5e7eb', 0.6);
        return 112;
      }

      drawLine(40, 104, 572, 104, '#e5e7eb', 0.6);

      // 3-Column Address Block: Supplier | Ship To | Bill To
      const addrTop = 120;
      drawText('Supplier', 40, addrTop, 8.8, true, '#111827');
      const supplierLines = [
        'CT Williams Technologies Inc',
        input.branch && !input.branch.toLowerCase().includes('mandela')
          ? input.branch
          : 'Lot 4 Mandela Avenue',
        'Georgetown',
        'shopify@ctwtech.com',
        '592 2239666',
      ];
      supplierLines.forEach((l, i) => {
        drawText(l, 40, addrTop + 14 + i * 11.5, 8.2, false, '#374151');
      });

      const custLines = [
        (input.customerName || 'Valued Customer').slice(0, 34),
        input.customerCompany ? input.customerCompany.slice(0, 34) : '',
        input.customerAddress ? input.customerAddress.slice(0, 34) : 'Georgetown',
        'Guyana',
        (input.customerEmail || input.customerPhone || '').slice(0, 34),
      ].filter(Boolean);

      drawText('Ship To', 222, addrTop, 8.8, true, '#111827');
      custLines.forEach((l, i) => {
        drawText(l, 222, addrTop + 14 + i * 11.5, 8.2, false, '#374151');
      });

      drawText('Bill To', 404, addrTop, 8.8, true, '#111827');
      custLines.forEach((l, i) => {
        drawText(l, 404, addrTop + 14 + i * 11.5, 8.2, false, '#374151');
      });

      return 204;
    };

    const drawTableHeader = (topY: number): number => {
      doc.rect(40, topY, 532, 20).fill('#f3f4f6');
      drawLine(40, topY, 572, topY, '#d1d5db', 0.7);
      drawLine(40, topY + 20, 572, topY + 20, '#d1d5db', 0.7);

      const bl = topY + 13.5;
      drawText('Item', 44, bl, 7.6, true, '#111827');
      drawTextRight('Unit Price', 254, bl, 7.6, true, '#111827');
      drawTextRight('Net Price', 320, bl, 7.6, true, '#111827');
      drawTextRight('Disc.', 354, bl, 7.6, true, '#111827');
      drawTextRight('TAX %', 398, bl, 7.6, true, '#111827');
      drawTextRight('TAX Amount', 466, bl, 7.6, true, '#111827');
      drawTextRight('Qty.', 496, bl, 7.6, true, '#111827');
      drawTextRight('Total', 568, bl, 7.6, true, '#111827');

      return topY + 20;
    };

    let curY = drawPageHeader(false);
    curY = drawTableHeader(curY);

    computedItems.forEach((item) => {
      const descLines = wrapPdfText(item.description, 32).slice(0, 4);
      const rowH = Math.max(30, 12 + descLines.length * 10.5 + 11);

      if (curY + rowH > 540) {
        doc.addPage();
        curY = drawPageHeader(true);
        curY = drawTableHeader(curY);
      }

      descLines.forEach((line, lIdx) => {
        drawText(line, 44, curY + 13 + lIdx * 10.5, 8, false, '#111827');
      });
      const skuTop = curY + 13 + descLines.length * 10.5 + 1;
      drawText(`SKU: ${item.sku}`, 44, skuTop, 7.2, false, '#6b7280');

      const numY = curY + 13;
      drawTextRight(formatMoney(item.unitPriceExcl, currency), 254, numY, 7.6, false, '#111827');
      drawTextRight(formatMoney(item.netPriceExcl, currency), 320, numY, 7.6, false, '#111827');
      drawTextRight(item.discText, 354, numY, 7.6, false, '#111827');
      drawTextRight(item.taxPctText, 398, numY, 7.6, false, '#111827');
      drawTextRight(formatMoney(item.taxAmount, currency), 466, numY, 7.6, false, '#111827');
      drawTextRight(String(item.qty), 496, numY, 7.6, false, '#111827');
      drawTextRight(formatMoney(item.lineTotalExcl, currency), 568, numY, 7.6, false, '#111827');

      curY += rowH;
      drawLine(40, curY, 572, curY, '#e5e7eb', 0.6);
    });

    if (curY + 210 > 735) {
      doc.addPage();
      curY = drawPageHeader(true) + 6;
    }

    // Summary Section (Left: Total Quantity / Total Paid | Right: SHIPPING .. Amount Due)
    const sumTop = curY + 14;
    drawText('Total Quantity', 44, sumTop + 10, 8.2, false, '#374151');
    drawTextRight(String(totalQty), 210, sumTop + 10, 8.2, false, '#111827');
    drawLine(40, sumTop + 16, 214, sumTop + 16, '#f3f4f6', 0.6);

    drawText('Total Paid', 44, sumTop + 28, 8.2, false, '#374151');
    drawTextRight(formatMoney(0, currency), 210, sumTop + 28, 8.2, false, '#111827');
    drawLine(40, sumTop + 34, 214, sumTop + 34, '#f3f4f6', 0.6);

    if (input.notes) {
      drawText('NOTES', 44, sumTop + 50, 7.5, true, '#374151');
      wrapPdfText(input.notes, 44)
        .slice(0, 3)
        .forEach((nl, idx) => {
          drawText(nl, 44, sumTop + 61 + idx * 10, 7.5, false, '#4b5563');
        });
    }

    let rY = sumTop;
    const summaryRows: Array<{ label: string; value: string; bold?: boolean; shaded?: boolean }> = [
      { label: 'SHIPPING', value: formatMoney(0, currency) },
      { label: 'SUBTOTAL', value: formatMoney(subtotalExcl, currency) },
      { label: 'SUBTOTAL (excl. tax)', value: formatMoney(subtotalExcl, currency) },
      { label: 'GST 14%', value: formatMoney(vatAmount, currency) },
      { label: 'TOTAL', value: formatMoney(grandTotal, currency), bold: true, shaded: true },
      { label: 'Amount Due', value: formatMoney(grandTotal, currency), bold: true },
    ];

    summaryRows.forEach((row) => {
      const rowH = row.shaded ? 20 : 17;
      if (row.shaded) {
        doc.rect(336, rY, 236, rowH).fill('#f3f4f6');
      }
      const bl = rY + (row.shaded ? 13.5 : 11.5);
      drawText(row.label, 342, bl, row.bold ? 8.8 : 8, Boolean(row.bold), '#111827');
      drawTextRight(row.value, 568, bl, row.bold ? 9 : 8.2, Boolean(row.bold), '#111827');
      drawLine(336, rY + rowH, 572, rY + rowH, '#e5e7eb', 0.5);
      rY += rowH;
    });

    // Verbatim Return Policy & Non-Returnable Items block anchored above page footer
    const policyTop = Math.max(rY + 18, 646);
    drawLine(40, policyTop - 8, 572, policyTop - 8, '#e5e7eb', 0.6);

    drawText('RETURN POLICY', 40, policyTop + 4, 7.8, true, '#111827');
    const rpLines = wrapPdfText(RETURN_POLICY_TEXT, 112);
    rpLines.forEach((line, idx) => {
      drawText(line, 40, policyTop + 15 + idx * 9.5, 7.2, false, '#4b5563');
    });

    const nrTop = policyTop + 15 + rpLines.length * 9.5 + 8;
    drawText('NON-RETURNABLE ITEMS', 40, nrTop, 7.8, true, '#111827');
    const nrLines = wrapPdfText(NON_RETURNABLE_TEXT, 112);
    nrLines.forEach((line, idx) => {
      drawText(line, 40, nrTop + 11 + idx * 9.5, 7.2, false, '#4b5563');
    });

    // Bottom footer on all pages: "Quotation <QuoteNumber>, Page X/Y"
    const range = doc.bufferedPageRange();
    const totalPages = range.count;
    for (let i = 0; i < totalPages; i++) {
      doc.switchToPage(range.start + i);
      drawLine(40, 744, 572, 744, '#e5e7eb', 0.6);
      drawText(
        `Quotation ${input.quoteNumber}, Page ${i + 1}/${totalPages}`,
        40,
        758,
        7.8,
        false,
        '#6b7280'
      );
    }

    doc.end();
  });

  return { buffer, subtotal: subtotalExcl, vatAmount, grandTotal };
}
