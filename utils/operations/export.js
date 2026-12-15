"use strict";

// Only the aggregate fields listed here may enter a download. Never export
// order numbers, payment or supplier references, or customer details.
const { crc32 } = require("node:zlib");

const finance = {
  sales: "Sales excluding cancellations",
  received: "Payments before refunds",
  refunds: "Refunds",
  retained: "Net collections",
  purchases: "Supplier purchases",
  shipping: "Supplier shipping",
  expenses: "Expenses including fees and tax",
  gateway: "Payment fees within expenses",
  taxes: "Taxes within expenses",
  returnShipping: "Return shipping within expenses",
  reimbursed: "Supplier reimbursements",
  estimatedOutstandingCosts: "Unpurchased items at source price (estimate)",
  estimatedContribution: "Estimated contribution",
  realizedContribution: "Realized contribution across all orders",
  reconciledContribution: "Contribution on confirmed orders only",
  settlementPending: "Supplier settlement pending",
  settlementOutstanding: "Supplier settlement outstanding",
  settlementPaid: "Supplier settlement paid",
  balancesDue: "Customer balances due",
  codAdvances: "COD advances",
  codDue: "COD outstanding",
};

const orders = {
  orders: "Orders received",
  paid: "Fully paid, excluding returns and refunds",
  automaticPurchase: "Purchased automatically",
  manualPurchase: "Purchased manually",
  awaitingConfirmation: "Awaiting supplier confirmation",
  shipped: "Shipped or out for delivery",
  delivered: "Delivered",
  cancelled: "Cancelled",
  returns: "Returns",
  attention: "Orders for review",
  paymentMismatch: "Payment mismatches",
  refundOpen: "Open refunds",
  negativeContribution: "Actual or forecast losses",
  unresolvedCosts: "Unknown costs",
  reconciledOrders: "Orders with confirmed contribution",
};

const activity = {
  imported: "New listings discovered",
  published: "Listings published",
  stock: "Listings with stock changes",
  prices: "Listings with price changes",
  repaired: "Import repairs",
  checks: "Supervisor checks",
  flaggedChecks: "Checks that detected issues",
  clearedGroups: "Issue groups cleared",
  schedulesRestored: "Sync schedules restored",
  evidenceGained: "Variant MRPs gained",
  evidenceLost: "Variant MRPs lost",
  optionsEnabled: "Variant activations",
  optionsDisabled: "Variant deactivations",
  caseOpened: "Department cases opened",
  caseVerified: "Verified fixes",
  caseReopened: "Recurring cases",
  caseEscalated: "Escalated cases",
  purchaseRecovered: "Purchasing restored",
  purchasePaused: "Purchasing paused",
  restricted: "Listings restricted at last check",
  requests: "Catalogue responses sampled",
  slowResponses: "Catalogue responses taking at least 1 second",
  serverErrors: "Server errors",
  meanResponseMs: "Average response time (ms)",
};

const n = (value, unit) => Number.isSafeInteger(value) ? value / unit : "Unknown";
function rows(title, labels, current, previous, unit = 1) {
  return [
    [title, "Current", ...(previous ? ["Previous"] : [])],
    ...Object.entries(labels).map(([key, label]) => [
      label, n(current[key], unit), ...(previous ? [n(previous[key], unit)] : []),
    ]),
  ];
}

const ist = (d) => new Date(+new Date(d) + 19800000).toISOString().slice(0, 16).replace("T", " ");
const range = (start, end) => ist(start) + " to " + ist(end) + " IST";
function sheet(data) {
  const prior = data.comparison;
  const highlights = [];
  for (const [label, item, unit] of [
    ["Top brand", data.topBrand, "units"],
    ["Top product", data.topProduct, "units"],
    ["Most loss orders for one brand", data.lossBrand, "orders"],
    ["Most loss orders for one product", data.lossProduct, "orders"],
    ["Most loss orders for one supplier", data.lossSupplier, "orders"],
  ]) {
    highlights.push(item ? label + " - " + item.name + " (" + item[unit] + " " + unit + ")" :
      label + " - No confirmed ranking");
  }
  return {
    title: prior ? "Business report" : "9 PM business briefing",
    lines: [
      "Current    " + range(data.since, data.until),
      ...(prior ? ["Previous  " + range(prior.since, prior.until)] : []),
      "Order creation windows. Status and costs recorded " + ist(data.recordedAt) + " IST.",
      "Incomplete totals show Unknown. Payment fees and taxes are already included in expenses.",
      "The unpurchased item estimate excludes delivery, processing fees and marketplace settlements.",
    ],
    money: rows("Finance (INR)", finance, data.finance, prior?.finance, 100),
    volume: rows("Orders", orders, data.counts, prior?.counts),
    work: prior ? [] : rows("Catalogue, recovery and service", activity, {
      ...data.counts,
      restricted: data.counts.recovery?.restricted,
    }),
    notes: [
      "Sales leaders count units on fully paid orders without refunds or returns.",
      "Loss rankings only count a loss for one brand, product or supplier if the whole basket matches.",
      ...highlights,
      ...(data.priorities.length ? data.priorities : ["No priorities identified in the recorded checks."]),
    ],
  };
}

// Store small OOXML parts without compression or filesystem access.
// No formulas or external resources. Even a leading '=' stays an inline string.
function zip(files) {
  const parts = [], directory = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = Buffer.from(path);
    const body = Buffer.from(content);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(33, 12); // deterministic ZIP date (1980-01-01)
    head.writeUInt32LE(crc32(body), 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(body.length, 22);
    head.writeUInt16LE(name.length, 26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50);
    index.writeUInt16LE(20, 4);
    head.copy(index, 6, 4);
    index.writeUInt32LE(offset, 42);
    parts.push(head, name, body);
    directory.push(index, name);
    offset += head.length + name.length + body.length;
  }
  const root = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(root.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, root, end]);
}

function xlsx(data) {
  const report = sheet(data);
  const xml = (str) => str.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const values = [
    ["GymDrobe | " + report.title], ...report.lines.map(line => [line]),
    [], ...report.money, [], ...report.volume, [], ...report.work,
    ["Rankings and priorities"], ...report.notes.map(line => [line]),
  ];
  const headings = new Set([report.money[0], report.volume[0], report.work[0]]);
  const merged = [];
  const grid = values.map((row, index) => {
    const heading = !index || headings.has(row) || row[0] === "Rankings and priorities";
    const line = index + 1;
    const note = row.length === 1;
    if (note) merged.push('<mergeCell ref="A' + line + ':C' + line + '"/>');
    const height = heading ? 24 : note ? 18 * Math.ceil(row[0].length / 80) : 18;
    const cells = row.map((value, col) => {
      const money = report.money.includes(row) && typeof value === "number";
      const style = heading ? 1 : money ? 2 : note ? 3 : 0;
      const cell = '<c r="' + "ABC"[col] + line + '" s="' + style + '"';
      return typeof value === "number" ? cell + '><v>' + value + '</v></c>' :
        cell + ' t="inlineStr"><is><t>' + xml(value) + '</t></is></c>';
    });
    return '<row r="' + line + '" ht="' + height + '" customHeight="1">' + cells.join("") + '</row>';
  }).join("");
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  function relationship(type, target, styles = false) {
    return '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + rel + '/' + type + '" Target="' + target + '"/>' +
      (styles ? '<Relationship Id="rId2" Type="' + rel + '/styles" Target="styles.xml"/>' : '') +
      '</Relationships>';
  }
  return zip({
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels": relationship("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": '<workbook xmlns="' + spreadsheet + '" xmlns:r="' + rel +
      '"><sheets><sheet name="GymDrobe" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": relationship("worksheet", "worksheets/sheet1.xml", true),
    "xl/styles.xml": `<styleSheet xmlns="${spreadsheet}">
      <fonts count="2">
        <font><sz val="11"/><name val="Calibri"/></font>
        <font><b/><color rgb="FFFFFFFF"/><sz val="12"/><name val="Calibri"/></font>
      </fonts>
      <fills count="3">
        <fill><patternFill patternType="none"/></fill>
        <fill><patternFill patternType="gray125"/></fill>
        <fill><patternFill patternType="solid"><fgColor rgb="FF103C36"/></patternFill></fill>
      </fills>
      <borders count="1"><border/></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="4">
        <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
        <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
        <xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
        <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">
          <alignment vertical="center" wrapText="1"/>
        </xf>
      </cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`,
    "xl/worksheets/sheet1.xml": '<worksheet xmlns="' + spreadsheet + '"><cols><col min="1" max="1" width="55" customWidth="1"/>' +
      '<col min="2" max="3" width="22" customWidth="1"/></cols><sheetData>'  + grid + '</sheetData>' +
      '<mergeCells count="' + merged.length + '">' + merged.join("") + '</mergeCells></worksheet>',
  });
}

// Fixed two-page printable statement. User-derived strings are restricted
// to escaped text operands. The editable workbook preserves Unicode names.
function pdf(data) {
  const report = sheet(data);
  const dark = "0.04 0.23 0.21";
  const muted = "0.20 0.31 0.31";
  const page = (number, sections, notes) => {
    let draw = "", y = 795;
    function text(x, label, size = 10, font = "F1", fill = dark) {
      const safe = String(label).replace(/[^ -~]/g, "?").replace(/[()\\]/g, "\\$&");
      draw += 'BT ' + fill + ' rg /' + font + ' ' + size + ' Tf ' + x + ' ' + y + ' Td (' + safe + ') Tj ET\n';
    }
    text(38, "GymDrobe", 19, "F2");
    text(356, report.title, 15, "F2");
    y -= 28;
    for (const line of report.lines) {
      text(38, line, 9, "F1", muted);
      y -= 14;
    }
    for (const section of sections) {
      if (!section.length) continue;
      y -= 17;
      for (const [i, row] of section.entries()) {
        if (!i) draw += dark + " rg 34 " + (y - 6) + " 525 21 re f\n";
        else if (i % 2 === 0) draw += "0.94 0.97 0.96 rg 34 " + (y - 5) + " 525 16 re f\n";
        row.forEach((v, j) => {
          const value = typeof v === "number" && section === report.money ? v.toFixed(2) : v;
          text([42, 332, 450][j], value, 10, i ? "F1" : "F2", i ? dark : "1 1 1");
        });
        y -= i ? 16 : 21;
      }
    }
    if (notes) {
      y -= 17;
      text(38, "Rankings and priorities", 12, "F2");
      y -= 20;
      for (const line of report.notes) {
        const printable = /[^ -~]/.test(line) || line.length > 100
          ? line.split(" - ")[0] + " - See Excel for the full name and count." : line;
        text(38, printable, 9, "F1", muted);
        y -= 14;
      }
    }
    y = 23;
    text(38, "GymDrobe   /   Operations   /   Admin only", 9);
    text(516, number + " of 2", 9);
    return draw;
  };
  const stream = (s) => "<< /Length " + Buffer.byteLength(s) + " >>\nstream\n" + s + "endstream";
  const pageObject = (ref) =>
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents " + ref + " 0 R >>";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [5 0 R 7 0 R] /Count 2 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
    pageObject(6), stream(page(1, [report.money, report.volume], false)),
    pageObject(8), stream(page(2, [report.work], true)),
  ];
  // Page one uses compact line heights to keep all order rows together.
  let file = "%PDF-1.4\n", refs = "";
  objects.forEach((object, i) => {
    refs += String(Buffer.byteLength(file)).padStart(10, "0") + " 00000 n \n";
    file += (i + 1) + " 0 obj\n" + object + "\nendobj\n";
  });
  const at = Buffer.byteLength(file);
  file += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n" + refs +
    "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + at + "\n%%EOF\n";
  return Buffer.from(file);
}

module.exports = { xlsx, pdf };
