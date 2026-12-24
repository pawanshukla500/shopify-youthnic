import invoiceService, { INVOICE_MAX_ROWS } from '../invoice/invoice.service';
import { YOUTHNIC_LOGO_BASE64 } from '../delhivery/label-logos';
import { encodeCode128Modules } from '../delhivery/barcode';
import { normalizeCourierName } from '../../utils/courier';
import { config } from '../../config';
import { PDFDocument, PDFFont, PDFPage, rgb, StandardFonts } from 'pdf-lib';
import logger from '../../utils/logger';

// Standard fonts only encode Latin-1; swap smart punctuation and replace anything else so drawText can't throw.
function safePdfText(t: unknown): string {
  return String(t ?? '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

function wrapPdfText(t: unknown, font: PDFFont, size: number, width: number, maxLines: number): string[] {
  const out: string[] = [];
  let cur = '';
  let cut = false;
  for (const w of safePdfText(t).split(/\s+/).filter(Boolean)) {
    const next = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) <= width || !cur) {
      cur = next;
      continue;
    }
    out.push(cur);
    cur = w;
    if (out.length === maxLines) {
      cut = true;
      break;
    }
  }
  if (!cut && cur) out.push(cur);
  if (out.length === 0) return [];
  if (cut || out.length > maxLines) {
    const lastIdx = Math.min(out.length, maxLines) - 1;
    out[lastIdx] = `${out[lastIdx].replace(/\.{1,3}$/, '')}...`;
  }
  return out.slice(0, maxLines);
}

/** Draw a crisp vector Code 128 barcode centered inside [x, x + width]. */
function drawPdfCode128(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  color = rgb(0, 0, 0)
): boolean {
  const encoded = encodeCode128Modules(text);
  if (!encoded) return false;
  const { modules } = encoded;
  const quiet = 6;
  const moduleW = width / (modules.length + quiet * 2);
  const startX = x + quiet * moduleW;

  let i = 0;
  while (i < modules.length) {
    if (modules[i] === '1') {
      let run = 0;
      while (i + run < modules.length && modules[i + run] === '1') run++;
      page.drawRectangle({
        x: startX + i * moduleW,
        y,
        width: run * moduleW,
        height,
        color,
      });
      i += run;
    } else {
      i++;
    }
  }
  return true;
}

/**
 * Merges multiple PDF buffers into a single combined PDF buffer.
 * Preserves exact page dimensions (such as standard 4x6" thermal labels),
 * vector barcodes, text, and embedded fonts.
 */
export async function mergePdfBuffers(buffers: (Buffer | Uint8Array)[]): Promise<Buffer> {
  const mergedPdf = await PDFDocument.create();

  for (let i = 0; i < buffers.length; i++) {
    const buf = buffers[i];
    if (!buf || buf.length === 0) continue;

    try {
      const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
      const pageIndices = doc.getPageIndices();
      const pages = await mergedPdf.copyPages(doc, pageIndices);
      for (const page of pages) {
        mergedPdf.addPage(page);
      }
    } catch (err: any) {
      logger.warn('Failed to merge PDF buffer at index ' + i, { error: err.message });
    }
  }

  const mergedBytes = await mergedPdf.save();
  return Buffer.from(mergedBytes);
}

/**
 * Creates a clean, authentic 4x6" (100mm x 150mm) thermal label PDF page
 * for an order when an upstream carrier PDF download fails or is unavailable.
 * Includes scannable vector Code128 barcodes for AWB & Order ID, bounded column
 * wrapping so text never overlaps payment boxes, and accurate SKU/item details.
 */
export async function create4x6FallbackPdf(
  order: any,
  waybillNumber: string,
  courierName?: string | null
): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  // 4x6 inches at 72 points per inch = 288 x 432 points
  const page = pdfDoc.addPage([288, 432]);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const black = rgb(0, 0, 0);
  const muted = rgb(0.35, 0.35, 0.38);
  const cleanAwb = String(waybillNumber || '').trim();
  const cleanOrderName = String(order.shopifyOrderName || `#${order.id || ''}`).trim();
  const rawCarrier = (courierName || order.shipment?.courier || '').trim();
  const carrierLabel = rawCarrier
    ? /amazon/i.test(rawCarrier)
      ? 'Velocity (Amazon)'
      : normalizeCourierName(rawCarrier, order.shipment?.labelUrl, cleanAwb)
    : 'Velocity';

  const drawText = (t: unknown, x: number, y: number, size: number, font: PDFFont = fontRegular, color = black) =>
    page.drawText(safePdfText(t), { x, y, size, font, color });
  const drawRight = (t: unknown, right: number, y: number, size: number, font: PDFFont = fontRegular, color = black) => {
    const str = safePdfText(t);
    page.drawText(str, { x: right - font.widthOfTextAtSize(str, size), y, size, font, color });
  };
  const drawCenter = (t: unknown, center: number, y: number, size: number, font: PDFFont = fontRegular, color = black) => {
    const str = safePdfText(t);
    page.drawText(str, { x: center - font.widthOfTextAtSize(str, size) / 2, y, size, font, color });
  };
  const hline = (y: number) => page.drawLine({ start: { x: 8, y }, end: { x: 280, y }, thickness: 1, color: black });

  // Outer frame
  page.drawRectangle({ x: 8, y: 8, width: 272, height: 416, borderColor: black, borderWidth: 1.5 });

  // 1. Header: Brand & Carrier
  drawText('V B EXPORT (Youthnic)', 16, 405, 9, fontBold);
  drawRight(carrierLabel, 272, 405, 9, fontBold);
  hline(396);

  // 2. AWB & Pin + Code128 Vector Barcode
  drawText(`AWB: ${cleanAwb}`, 16, 381, 10.5, fontBold);
  drawRight(`PIN: ${order.customerPincode || '000000'}`, 272, 381, 10, fontBold);
  const drewAwbBarcode = drawPdfCode128(page, cleanAwb, 22, 338, 244, 34, black);
  if (drewAwbBarcode) {
    drawCenter(cleanAwb, 144, 327, 8, fontBold);
  }
  hline(320);

  // 3. Consignee (bounded left col x=16..168, maxWidth=152) + Payment Box (x=176..272)
  const isCod = order.paymentMethod === 'COD' || order.shipment?.paymentMode === 'COD';
  const leftWidth = 152;
  let cy = 307;
  drawText('SHIP TO:', 16, cy, 7.5, fontBold, muted);
  cy -= 10;
  for (const line of wrapPdfText(order.customerName || 'Customer', fontBold, 9, leftWidth, 2)) {
    drawText(line, 16, cy, 9, fontBold);
    cy -= 10.5;
  }
  const fullAddr = [order.customerAddress || order.customerAddress1 || '', order.customerAddress2 || '']
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .join(', ');
  for (const line of wrapPdfText(fullAddr, fontRegular, 7.5, leftWidth, 3)) {
    drawText(line, 16, cy, 7.5, fontRegular);
    cy -= 9;
  }
  const city = String(order.customerCity || '').trim().toUpperCase();
  const state = String(order.customerState || order.customerProvince || '').trim().toUpperCase();
  const pin = String(order.customerPincode || '').trim();
  const geoLine = `${city}${state ? ` (${state})` : ''}${pin ? ` - ${pin}` : ''}`;
  for (const line of wrapPdfText(geoLine, fontBold, 7.5, leftWidth, 2)) {
    drawText(line, 16, cy, 7.5, fontBold);
    cy -= 9;
  }
  drawText(`Phone: ${order.customerPhone || 'N/A'}`, 16, cy, 7.5, fontRegular);

  // Payment Box cleanly positioned at x=176..272
  page.drawRectangle({ x: 176, y: 244, width: 96, height: 68, borderColor: black, borderWidth: 1 });
  drawCenter(isCod ? 'COD' : 'PREPAID', 224, 294, 11.5, fontBold);
  drawCenter(`INR ${(Number(order.totalAmount) || 0).toFixed(2)}`, 224, 276, 9, fontBold);
  drawCenter(isCod ? 'COLLECT CASH' : 'DO NOT COLLECT', 224, 256, 7.2, fontBold);

  const midBottom = Math.min(cy - 8, 232);
  hline(midBottom);

  // 4. Order Info & Code128 Order Barcode
  const ordTop = midBottom - 13;
  drawText(`Order: ${cleanOrderName}`, 16, ordTop, 10, fontBold);
  drawText('Seller: Youthnic (Surat - 395002)', 16, ordTop - 12, 7, fontRegular, muted);
  const shipDate = order.shopifyCreatedAt ? new Date(order.shopifyCreatedAt) : new Date();
  drawText(`Date: ${shipDate.toISOString().slice(0, 10)}`, 16, ordTop - 22, 7, fontRegular, muted);

  const ordBarcodeClean = cleanOrderName.replace('#', '');
  drawPdfCode128(page, ordBarcodeClean, 174, ordTop - 17, 98, 24, black);
  drawCenter(ordBarcodeClean, 223, ordTop - 25, 6.5, fontBold);

  const ordBottom = ordTop - 32;
  hline(ordBottom);

  // 5. Items List (shows ALL items that fit cleanly with Qty & SKU)
  const items = Array.isArray(order.items) ? order.items : [];
  const totalQty = items.reduce((s: number, it: any) => s + (Number(it.quantity) || 1), 0);
  let itemY = ordBottom - 12;
  drawText(`ITEMS (${totalQty} pcs / ${items.length} SKU${items.length === 1 ? '' : 's'})`, 16, itemY, 8, fontBold);
  itemY -= 11;

  const returnFloor = 46;
  let renderedItems = 0;
  for (let i = 0; i < items.length; i++) {
    if (itemY < returnFloor + 12) break;
    const it = items[i];
    const qty = Number(it.quantity) || 1;
    const skuPart = it.sku ? ` [SKU: ${it.sku}]` : '';
    const variantPart =
      it.variantTitle && it.variantTitle !== 'Default Title' ? ` (${it.variantTitle})` : '';
    const lineText = `${qty}x ${it.title || 'Item'}${variantPart}${skuPart}`;
    const wrappedItem = wrapPdfText(lineText, fontRegular, 7.2, 256, 2);
    if (itemY - wrappedItem.length * 8.5 < returnFloor) break;
    for (const wl of wrappedItem) {
      drawText(wl, 16, itemY, 7.2, fontRegular);
      itemY -= 8.5;
    }
    itemY -= 2;
    renderedItems++;
  }
  if (renderedItems < items.length) {
    drawText(
      `+ ${items.length - renderedItems} more item(s) - see attached GST Tax Invoice`,
      16,
      Math.max(itemY, returnFloor + 2),
      7,
      fontBold,
      muted
    );
  }

  hline(40);

  // 6. Return address footer
  const retLines = wrapPdfText(
    'Return Address: 7004, HTC Market - 1, Anjana Farm, Near Raghukul Market, Surat, Gujarat - 395002',
    fontRegular,
    6.8,
    256,
    2
  );
  retLines.forEach((line, idx) => {
    drawText(line, 16, 29 - idx * 9, 6.8, fontRegular, muted);
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}

/**
 * 4x6" (288 x 432 pt) GST tax invoice PDF in the Velocity-style layout.
 * Uses the same numbers as the HTML invoice (invoiceService.buildInvoiceData).
 */
export async function create4x6InvoicePdf(
  order: any,
  _waybillNumber?: string,
  _courierName?: string | null
): Promise<Buffer> {
  const d = invoiceService.buildInvoiceData(order);
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([288, 432]);
  const reg = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const logo = await pdfDoc.embedPng(Buffer.from(YOUTHNIC_LOGO_BASE64.split(',')[1], 'base64'));

  const navy = rgb(0.17, 0.21, 0.38); // #2b3561
  const title = rgb(0.18, 0.23, 0.4); // #2e3a66
  const head = rgb(0.23, 0.24, 0.42); // #3a3e6b
  const muted = rgb(0.42, 0.45, 0.5); // #6b7280
  const rule = rgb(0.89, 0.9, 0.93); // #e3e6ee
  const cardBg = rgb(0.965, 0.969, 0.984); // #f6f7fb
  const white = rgb(1, 1, 1);
  const M = 12;
  const R = 276;
  type Font = typeof reg;

  // shortcut: Helvetica has no ₹ glyph, so the PDF prints "Rs."; embedding a TTF needs @pdf-lib/fontkit.
  const money = (n: number) => `Rs.${n.toFixed(2)}`;
  // Standard fonts only encode Latin-1; shared safePdfText/wrapPdfText handle sanitization & wrapping.
  const safe = safePdfText;
  const text = (t: unknown, x: number, y: number, size: number, font: Font = reg, color = navy) =>
    page.drawText(safe(t), { x, y, size, font, color });
  const textR = (t: unknown, right: number, y: number, size: number, font: Font = reg, color = navy) => {
    const str = safe(t);
    page.drawText(str, { x: right - font.widthOfTextAtSize(str, size), y, size, font, color });
  };
  const textC = (t: unknown, center: number, y: number, size: number, font: Font = reg, color = navy) => {
    const str = safe(t);
    page.drawText(str, { x: center - font.widthOfTextAtSize(str, size) / 2, y, size, font, color });
  };
  const wrap = wrapPdfText;
  // pdf-lib draws SVG paths from (x, y) with y growing downwards
  const roundRect = (x: number, top: number, w: number, h: number, r: number, color = cardBg) =>
    page.drawSvgPath(
      `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`,
      { x, y: top, color }
    );
  const hline = (y: number) => page.drawLine({ start: { x: M, y }, end: { x: R, y }, thickness: 0.5, color: rule });

  // 1. Header: logo + "Tax Invoice"
  const logoH = 18;
  page.drawImage(logo, { x: M, y: 432 - M - logoH, width: (logo.width / logo.height) * logoH, height: logoH });
  textR('Tax Invoice', R, 407, 13, bold, title);

  // 2. Meta grid (3 x 2)
  const meta: Array<[string, string]> = [
    ['Invoice Date', d.invoiceDate],
    ['Order No.', d.orderName],
    ['Order Date', d.orderDate],
    ['Invoice No.', d.invoiceNumber],
    ['Payment Status', d.paymentStatus],
    ['Store', d.store],
  ];
  meta.forEach(([label, value], i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const x = M + col * 88 + (col ? 6 : 0);
    const y = 384 - row * 22;
    text(label, x, y, 5.5, reg, muted);
    text(value, x, y - 9, 7);
  });
  [M + 88, M + 176].forEach((x) =>
    page.drawLine({ start: { x, y: 350 }, end: { x, y: 392 }, thickness: 0.5, color: rule })
  );

  // 3. Shipping Address / From cards
  type CardLine = { t: string; font: Font; color: typeof navy; size: number };
  const cardW = 129;
  const inner = cardW - 12;
  const shipLines: CardLine[] = [
    { t: 'Shipping Address', font: reg, color: muted, size: 5.8 },
    { t: d.shipTo.name, font: bold, color: navy, size: 6.3 },
    ...wrap(d.shipTo.address, reg, 6.3, inner, 3).map((t) => ({ t, font: reg, color: navy, size: 6.3 })),
    { t: `${d.shipTo.city},`, font: reg, color: navy, size: 6.3 },
    { t: `${d.shipTo.state} ${d.shipTo.pincode}`, font: reg, color: navy, size: 6.3 },
  ];
  const fromLines: CardLine[] = [
    { t: 'From', font: reg, color: muted, size: 5.8 },
    { t: d.from.name, font: reg, color: navy, size: 6.3 },
    ...wrap(d.from.address, reg, 6.3, inner, 3).map((t) => ({ t, font: reg, color: navy, size: 6.3 })),
    { t: `GSTIN: ${d.from.gstin}`, font: bold, color: navy, size: 6.3 },
  ];
  const cardTop = 342;
  const cardH = 8 + Math.max(shipLines.length, fromLines.length) * 8;
  [shipLines, fromLines].forEach((lines, i) => {
    const x = M + i * (cardW + 6);
    roundRect(x, cardTop, cardW, cardH, 4);
    lines.forEach((l, j) => text(l.t, x + 6, cardTop - 10 - j * 8, l.size, l.font, l.color));
  });

  // 4. Items table
  const col = { sno: M + 9, name: M + 20, qty: M + 116, amount: M + 156, discount: M + 184, gst: M + 222, net: R - 3, sumLabel: M + 210 };
  let y = cardTop - cardH - 8;
  const tableTop = y;
  roundRect(M, y, R - M, 12, 3, head);
  page.drawRectangle({ x: M, y: y - 12, width: R - M, height: 6, color: head }); // square off the bottom corners
  const hy = y - 8.5;
  textC('S No.', col.sno, hy, 5.8, reg, white);
  text('Product Name', col.name, hy, 5.8, reg, white);
  textC('Qty', col.qty, hy, 5.8, reg, white);
  textR('Amount', col.amount, hy, 5.8, reg, white);
  textR('Discount', col.discount, hy, 5.8, reg, white);
  textR('GST', col.gst, hy, 5.8, reg, white);
  textR('Amount', col.net, hy, 5.8, reg, white);
  y -= 12;

  const sumRows: Array<[string, number]> = [
    ...(d.shipping > 0 ? ([[`Shipping (incl. GST ${money(d.shippingGst)})`, d.shipping]] as Array<[string, number]>) : []),
    ...(d.otherCharges > 0 ? ([['Other Charges', d.otherCharges]] as Array<[string, number]>) : []),
    ['Total', d.total],
    ['Payment Received', d.received],
    ['Total Payment Due', d.due],
  ];
  const wordLines = wrap(`INR ${d.words}`, reg, 6.2, R - M - 10, 2);
  const reserved = 30 /* footer */ + sumRows.length * 12 + 12 + wordLines.length * 7.5 + 12 /* more-items row */;

  let shownCount = 0;
  for (const [i, l] of d.lines.entries()) {
    if (i >= INVOICE_MAX_ROWS) break;
    const titleLines = wrap(l.title, reg, 6, 90, 3);
    const rowH = 6 + titleLines.length * 7.5 + 13;
    if (y - rowH < reserved) break;
    const by = y - 8;
    textC(`${i + 1}.`, col.sno, by, 6);
    titleLines.forEach((t, k) => text(t, col.name, by - k * 7.5, 6));
    const subY = by - titleLines.length * 7.5;
    text(`SKU: ${l.sku}`, col.name, subY, 5, reg, muted);
    text(`HSN: ${l.hsn}`, col.name, subY - 6.5, 5, reg, muted);
    textC(String(l.qty), col.qty, by, 6);
    textR(money(l.amount), col.amount, by, 6);
    textR(l.discount.toFixed(2), col.discount, by, 6);
    const gstText = `${l.gst.toFixed(2)} | ${l.gstRate}%`;
    // Long amounts at 18% need a smaller size to stay clear of the Discount column.
    textR(gstText, col.gst, by, gstText.length > 11 ? 5 : 6);
    textR(money(l.net), col.net, by, 6);
    y -= rowH;
    hline(y);
    shownCount++;
  }

  const hidden = d.lines.length - shownCount;
  if (hidden > 0) {
    text(`+ ${hidden} more item${hidden > 1 ? 's' : ''} (included in the total)`, M + 5, y - 8.5, 6, reg, muted);
    y -= 12;
    hline(y);
  }
  for (const [label, value] of sumRows) {
    textR(label, col.sumLabel, y - 8.5, 6.3);
    textR(money(value), col.net, y - 8.5, 6.3);
    y -= 12;
    hline(y);
  }
  text('Amount Chargeable (in words)', M + 5, y - 9, 5.8, reg, muted);
  wordLines.forEach((t, k) => text(t, M + 5, y - 17 - k * 7.5, 6.2));
  y -= 12 + wordLines.length * 7.5;
  hline(y);
  [M, R].forEach((x) => page.drawLine({ start: { x, y: tableTop - 12 }, end: { x, y }, thickness: 0.5, color: rule }));

  // 5. Footer
  text('This is a computer-generated invoice; no signature is required.', M, 20, 5, reg, muted);
  text('Unless otherwise stated, tax on this invoice is not payable under reverse charge', M, 13, 5, reg, muted);

  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}
