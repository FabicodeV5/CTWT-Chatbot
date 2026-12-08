import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';

export interface QuoteItemInput {
  name: string;
  quantity: number;
  unitPrice: number;
}

export interface QuotePdfInput {
  quoteNumber: string;
  customerName: string;
  customerPhone?: string;
  customerCompany?: string;
  advisorName?: string;
  advisorEmail?: string;
  branch?: string;
  currency: 'GYD' | 'USD';
  validDays: number;
  includeVat?: boolean;
  discount?: number;
  notes?: string;
  items: QuoteItemInput[];
}

function formatQuoteCurrency(amount: number, currency: string): string {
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

function guyanaDateFormatted(offsetDays = 0): string {
  const ms = Date.now() - 4 * 60 * 60 * 1000 + offsetDays * 86400 * 1000;
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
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
  const discount = Math.max(0, Number(input.discount) || 0);
  const issueDate = guyanaDateFormatted(0);
  const validUntil = guyanaDateFormatted(validDays);

  const normalizedItems = input.items.map((it) => {
    const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
    const unitPrice = Math.max(0, Number(it.unitPrice) || 0);
    return {
      description: String(it.name || 'Product').trim(),
      qty,
      unitPrice,
      lineTotal: qty * unitPrice,
    };
  });

  const subtotal = normalizedItems.reduce((acc, it) => acc + it.lineTotal, 0);
  const taxable = Math.max(0, subtotal - discount);
  const vatAmount = input.includeVat ? taxable * 0.14 : 0;
  const grandTotal = taxable + vatAmount;

  // Use the exact same logo file as /dashboard/logo.png in app.js
  const logoPath = path.resolve(process.cwd(), 'public/dashboard/logo.png');
  const hasLogo = fs.existsSync(logoPath);
  const logoDims = hasLogo ? readPngDimensions(logoPath) || { width: 300, height: 100 } : null;

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const W = 612;
    const doc = new PDFDocument({
      size: 'LETTER',
      margin: 0,
      bufferPages: true,
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Match app.js baseline coordinates (PDFKit places text by top ascender ~ baseline - 0.78*size)
    const drawText = (
      txt: string,
      x: number,
      baselineTop: number,
      size = 10,
      bold = false,
      color = '#1e293b'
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
      size = 10,
      bold = false,
      color = '#1e293b'
    ) => {
      const s = String(txt ?? '');
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
      const w = doc.widthOfString(s);
      doc.text(s, Math.max(36, rightX - w), baselineTop - size * 0.78, { lineBreak: false });
    };

    const drawLine = (x1: number, y1: number, x2: number, y2: number, color: string, lw = 0.6) => {
      doc.save().lineWidth(lw).strokeColor(color).moveTo(x1, y1).lineTo(x2, y2).stroke().restore();
    };

    const drawPageHeader = (isContinuation: boolean): number => {
      // Top blue accent bar (rgb 30, 64, 175)
      doc.rect(0, 0, W, 10).fill('#1e40af');

      let leftTop = 30;
      if (hasLogo && logoDims && !isContinuation) {
        const maxH = 44;
        const maxW = 155;
        let drawW = (logoDims.width / logoDims.height) * maxH;
        let drawH = maxH;
        if (drawW > maxW) {
          drawW = maxW;
          drawH = (logoDims.height / logoDims.width) * maxW;
        }
        try {
          doc.rect(40, 24, drawW, drawH).fill('#ffffff');
          doc.image(logoPath, 40, 24, { width: drawW, height: drawH });
          leftTop = 28 + drawH + 10;
        } catch {
          leftTop = 30;
        }
      }

      drawText('C.T. WILLIAMS TECHNOLOGIES INC.', 40, leftTop, 11, true, '#1e40af');
      drawText('Shaping The Future Today', 40, leftTop + 13, 8.5, true, '#64748b');
      drawText(input.branch || 'Lot 4 Mandela Ave, Georgetown, Guyana', 40, leftTop + 26, 8.5, false, '#475569');
      drawText('Tel: +592 227-4247 / 227-4111  |  www.ctwtech.com', 40, leftTop + 38, 8.5, false, '#475569');

      drawTextRight('QUOTATION', 572, 38, 20, true, '#1e40af');
      drawTextRight('Quote #: ' + input.quoteNumber, 572, 58, 10, true, '#333333');
      drawTextRight('Date: ' + issueDate, 572, 73, 9, false, '#475569');
      drawTextRight('Valid Until: ' + validUntil, 572, 86, 9, false, '#475569');
      drawTextRight('Currency: ' + currency, 572, 99, 9, true, '#475569');

      return Math.max(leftTop + 52, 116);
    };

    const drawTableHeader = (topY: number): number => {
      doc.rect(40, topY, 532, 22).fill('#363b3e');
      drawText('#', 48, topY + 14.5, 9, true, '#ffffff');
      drawText('DESCRIPTION / PRODUCT', 72, topY + 14.5, 9, true, '#ffffff');
      drawTextRight('QTY', 368, topY + 14.5, 9, true, '#ffffff');
      drawTextRight('UNIT PRICE', 465, topY + 14.5, 9, true, '#ffffff');
      drawTextRight('LINE TOTAL', 564, topY + 14.5, 9, true, '#ffffff');
      return topY + 22;
    };

    let curY = drawPageHeader(false);

    // PREPARED FOR & PREPARED BY boxes
    doc.save().lineWidth(0.6);
    doc.rect(40, curY, 258, 68).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.rect(314, curY, 258, 68).fillAndStroke('#f8fafc', '#cbd5e1');
    doc.restore();

    drawText('PREPARED FOR', 50, curY + 15, 8.5, true, '#1e40af');
    drawText('PREPARED BY', 324, curY + 15, 8.5, true, '#1e40af');

    drawText((input.customerName || 'Valued Customer').slice(0, 42), 50, curY + 30, 10, true, '#1e293b');
    drawText('WhatsApp: ' + (input.customerPhone || '-'), 50, curY + 44, 8.8, false, '#475569');
    if (input.customerCompany) {
      drawText(input.customerCompany.slice(0, 46), 50, curY + 57, 8.5, false, '#475569');
    }

    drawText((input.advisorName || 'CTWT Sales Advisor').slice(0, 42), 324, curY + 30, 10, true, '#1e293b');
    if (input.advisorEmail) {
      drawText(input.advisorEmail.slice(0, 46), 324, curY + 44, 8.8, false, '#475569');
    }
    drawText('C.T. Williams Technologies Inc.', 324, curY + 57, 8.5, false, '#475569');

    curY += 82;
    curY = drawTableHeader(curY);

    normalizedItems.forEach((item, idx) => {
      const descLines = wrapPdfText(item.description, 46).slice(0, 3);
      const rowH = Math.max(24, 10 + descLines.length * 12);

      if (curY + rowH > 620) {
        doc.addPage();
        curY = drawPageHeader(true) + 8;
        curY = drawTableHeader(curY);
      }

      if (idx % 2 === 1) {
        doc.rect(40, curY, 532, rowH).fill('#f8fafc');
      }
      drawLine(40, curY + rowH, 572, curY + rowH, '#e2e8f0', 0.5);

      drawText(String(idx + 1), 48, curY + 15, 9, false, '#333333');
      descLines.forEach((line, lIdx) => {
        drawText(line, 72, curY + 15 + lIdx * 11.5, 9, lIdx === 0, '#333333');
      });

      drawTextRight(String(item.qty), 368, curY + 15, 9, false, '#333333');
      drawTextRight(formatQuoteCurrency(item.unitPrice, currency), 465, curY + 15, 9, false, '#333333');
      drawTextRight(formatQuoteCurrency(item.lineTotal, currency), 564, curY + 15, 9, true, '#333333');

      curY += rowH;
    });

    if (curY + 130 > 730) {
      doc.addPage();
      curY = drawPageHeader(true) + 12;
    }

    curY += 14;
    const summaryStartTop = curY;

    if (input.notes) {
      drawText('TERMS & NOTES', 40, summaryStartTop + 10, 8.5, true, '#363b3e');
      const noteLines = wrapPdfText(input.notes, 54).slice(0, 5);
      noteLines.forEach((nl, i) => {
        drawText(nl, 40, summaryStartTop + 24 + i * 12, 8.5, false, '#475569');
      });
    }

    let totY = summaryStartTop;
    drawText('Subtotal:', 375, totY + 12, 9.5, false, '#475569');
    drawTextRight(formatQuoteCurrency(subtotal, currency), 564, totY + 12, 9.5, true, '#1e293b');
    totY += 18;

    if (discount > 0) {
      drawText('Discount:', 375, totY + 12, 9.5, false, '#b91c1c');
      drawTextRight('- ' + formatQuoteCurrency(discount, currency), 564, totY + 12, 9.5, true, '#b91c1c');
      totY += 18;
    }

    if (input.includeVat) {
      drawText('VAT (14%):', 375, totY + 12, 9.5, false, '#475569');
      drawTextRight(formatQuoteCurrency(vatAmount, currency), 564, totY + 12, 9.5, true, '#1e293b');
      totY += 20;
    } else {
      totY += 4;
    }

    doc.rect(368, totY, 204, 26).fill('#1e40af');
    drawText('TOTAL:', 378, totY + 17, 10.5, true, '#ffffff');
    drawTextRight(formatQuoteCurrency(grandTotal, currency), 564, totY + 17, 11, true, '#ffffff');

    // Draw identical footer on every buffered page
    const range = doc.bufferedPageRange();
    const totalPages = range.count;
    for (let i = 0; i < totalPages; i++) {
      doc.switchToPage(range.start + i);
      drawLine(40, 742, 572, 742, '#cbd5e1', 0.6);
      drawText(
        'Thank you for choosing C.T. Williams Technologies Inc. - Shaping The Future Today',
        40,
        756,
        8,
        false,
        '#64748b'
      );
      if (totalPages > 1) {
        drawTextRight(`Page ${i + 1} of ${totalPages}`, 572, 756, 8, false, '#64748b');
      }
    }

    doc.end();
  });

  return { buffer, subtotal, vatAmount, grandTotal };
}
