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
  customerCompany?: string;
  currency: 'GYD' | 'USD';
  validDays: number;
  includeVat?: boolean;
  discount?: number;
  notes?: string;
  items: QuoteItemInput[];
}

function formatMoney(amount: number, currency: string): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${currency} ${safe.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function guyanaDateString(offsetDays = 0): string {
  const ms = Date.now() - 4 * 60 * 60 * 1000 + offsetDays * 86400 * 1000;
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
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

  const normalizedItems = input.items.map((it) => {
    const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
    const unit = Math.max(0, Number(it.unitPrice) || 0);
    return {
      name: String(it.name || 'Item').trim(),
      quantity: qty,
      unitPrice: unit,
      lineTotal: qty * unit,
    };
  });

  const subtotal = normalizedItems.reduce((acc, it) => acc + it.lineTotal, 0);
  const taxable = Math.max(0, subtotal - discount);
  const vatAmount = input.includeVat ? taxable * 0.14 : 0;
  const grandTotal = taxable + vatAmount;

  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header band
    doc.rect(0, 0, 612, 92).fill('#0f172a');

    // Logo
    const logoLight = path.resolve(process.cwd(), 'public/dashboard/logo-light.png');
    const logoDark = path.resolve(process.cwd(), 'public/dashboard/logo.png');
    const logoPath = fs.existsSync(logoLight) ? logoLight : fs.existsSync(logoDark) ? logoDark : null;

    if (logoPath) {
      try {
        doc.image(logoPath, 40, 18, { fit: [150, 56] });
      } catch {
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(15).text('C.T. Williams Technologies Inc.', 40, 28);
      }
    } else {
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(15).text('C.T. Williams Technologies Inc.', 40, 28);
    }

    // Right header title
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(20).text('QUOTATION', 350, 22, {
      width: 222,
      align: 'right',
    });
    doc.font('Helvetica').fontSize(9.5).fillColor('#cbd5e1');
    doc.text(`Quote #: ${input.quoteNumber}`, 350, 48, { width: 222, align: 'right' });
    doc.text(`Date: ${guyanaDateString(0)}  |  Valid Until: ${guyanaDateString(validDays)}`, 300, 63, {
      width: 272,
      align: 'right',
    });

    // Company & Customer info
    let y = 112;
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10).text('C.T. Williams Technologies Inc.', 40, y);
    doc.font('Helvetica').fontSize(8.5).fillColor('#475569');
    doc.text('Lot 4 Mandela Avenue, Georgetown, Guyana', 40, y + 14);
    doc.text('Giftland Mall, Georgetown, Guyana', 40, y + 26);
    doc.text('Web: https://ctwtech.store  |  WhatsApp: +592 647-0099', 40, y + 38);

    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(10).text('PREPARED FOR:', 340, y);
    doc.font('Helvetica').fontSize(9.5).fillColor('#1e293b');
    doc.text(input.customerName || 'Valued Customer', 340, y + 14, { width: 232 });
    if (input.customerCompany) {
      doc.fillColor('#475569').fontSize(8.5).text(input.customerCompany, 340, y + 28, { width: 232 });
    }

    // Table header
    y = 182;
    doc.rect(40, y, 532, 24).fill('#1e293b');
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9);
    doc.text('ITEM / DESCRIPTION', 48, y + 7, { width: 265 });
    doc.text('QTY', 318, y + 7, { width: 42, align: 'center' });
    doc.text('UNIT PRICE', 365, y + 7, { width: 95, align: 'right' });
    doc.text('TOTAL', 465, y + 7, { width: 100, align: 'right' });

    y += 28;
    doc.font('Helvetica').fontSize(9);

    normalizedItems.forEach((item, idx) => {
      if (y > 640) {
        doc.addPage();
        y = 48;
      }
      const textHeight = doc.heightOfString(item.name, { width: 265 });
      const rowHeight = Math.max(22, textHeight + 10);

      if (idx % 2 === 1) {
        doc.rect(40, y - 3, 532, rowHeight).fill('#f8fafc');
      }

      doc.fillColor('#0f172a').font('Helvetica').text(item.name, 48, y + 2, { width: 265 });
      doc.text(String(item.quantity), 318, y + 2, { width: 42, align: 'center' });
      doc.text(formatMoney(item.unitPrice, currency), 365, y + 2, { width: 95, align: 'right' });
      doc.font('Helvetica-Bold').text(formatMoney(item.lineTotal, currency), 465, y + 2, {
        width: 100,
        align: 'right',
      });

      y += rowHeight;
      doc.moveTo(40, y - 2).lineTo(572, y - 2).lineWidth(0.5).strokeColor('#e2e8f0').stroke();
    });

    // Totals block
    y += 14;
    if (y > 650) {
      doc.addPage();
      y = 48;
    }

    const drawTotalRow = (label: string, val: string, bold = false) => {
      doc.fillColor('#334155').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5);
      doc.text(label, 355, y, { width: 105, align: 'right' });
      doc.fillColor('#0f172a').text(val, 465, y, { width: 100, align: 'right' });
      y += 16;
    };

    drawTotalRow('Subtotal:', formatMoney(subtotal, currency), false);
    if (discount > 0) {
      drawTotalRow('Discount:', `- ${formatMoney(discount, currency)}`, false);
    }
    if (input.includeVat) {
      drawTotalRow('VAT (14%):', formatMoney(vatAmount, currency), false);
    }

    y += 4;
    doc.rect(345, y - 4, 227, 26).fill('#0f172a');
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(10.5);
    doc.text('GRAND TOTAL:', 355, y + 3, { width: 105, align: 'right' });
    doc.text(formatMoney(grandTotal, currency), 465, y + 3, { width: 100, align: 'right' });
    y += 38;

    if (input.notes) {
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(9).text('Notes:', 40, y);
      doc.fillColor('#475569').font('Helvetica').fontSize(8.5).text(input.notes, 40, y + 13, { width: 532 });
      y += 36;
    }

    // Footer
    doc.fillColor('#64748b').font('Helvetica').fontSize(8);
    doc.text(
      `Prices and stock availability are subject to confirmation at the time of purchase. Valid for ${validDays} days. Thank you for choosing C.T. Williams Technologies Inc.`,
      40,
      732,
      { width: 532, align: 'center' }
    );

    doc.end();
  });

  return { buffer, subtotal, vatAmount, grandTotal };
}
