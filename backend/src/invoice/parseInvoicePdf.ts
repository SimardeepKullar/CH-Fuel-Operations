import { parseInvoiceRecords, type ParsedInvoice } from "./parseInvoiceCsv.js";
import type { InvoiceProductType } from "./productCode.js";

export class InvoicePdfFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvoicePdfFormatError";
  }
}

/** pdf-parse's own per-page footer, e.g. "-- 1 of 1 --". */
const PAGE_MARKER_PATTERN = /^-- \d+ of \d+ --$/;
/** BVD's own page footer, repeated on every page. */
const PAGE_FOOTER_PATTERN = /^Page \d+ of \d+ Pages$/;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}:\d{2}$/;
const NUMERIC = /^-?[\d,]+\.?\d*$/;
const FUEL_AUTH = /^[A-Z]\d+-[A-Z]{1,2}$/;
const EXPRESS_AUTH = /^E\d+$/;
/** A "Money Code" row's auth code has no "E" (invoice 1057594, T-137). Long
 * enough that a blank one cannot let the tractor number stand in for it. */
const MONEY_CODE_AUTH = /^\d{8,}$/;
/** A CUR cell's shape: `US`, `CN` — or a code the core will quarantine as
 * UNKNOWN_CURRENCY rather than this reader guessing at it (T-61). */
const CURRENCY_CODE = /^[A-Z]{2}$/;

/** The 11 numeric columns closing a fuel line: QTY, Retail, Billed, Pre Tax
 * AMT, HST, GST, PST, QST, Disc Rate, Disc AMT, Final AMT. */
const FUEL_TRAILING_NUMERICS = 11;

function tokenize(line: string): string[] {
  return line.split(/[\t ]+/).filter((t) => t.length > 0);
}

/** The PDF prints money with thousands separators ("48,450.68") where the CSV
 * does not. Stripped here, at the boundary, rather than loosening the shared
 * decimal validator for every caller. */
function stripGrouping(value: string): string {
  return NUMERIC.test(value) ? value.replace(/,/g, "") : value;
}

/**
 * Extracted text puts every cell of a row on one line, separated by tabs
 * where the layout gap was wide enough and plain spaces where it was not —
 * so the delimiter is unreliable but the column *order* is fixed. Rows are
 * therefore read by anchoring on shapes that cannot be confused (a trailing
 * currency code, a fixed count of numerics, a timestamp) and walking inward,
 * which also absorbs the multi-word driver names and city names that make a
 * naive split ambiguous.
 *
 * Site name and city are the one boundary no token shape marks. A US site
 * name carries the store number ("LOVES #368"), so the `#` token ends it. A
 * CA site name has none ("BVD MISSISSAUGA - SHAWSON", then "MISSISSAUGA"),
 * but the layout gap after it is always wide enough to extract as a tab —
 * on all 60 rows of the real CA invoice — so there the raw line's tab ends
 * it instead.
 */
interface FuelLineCells {
  authCode: string;
  driverName: string;
  unit: string;
  occurredAt: string;
  siteRef: string;
  siteName: string;
  city: string;
  state: string;
  prod: string;
  numerics: string[];
  /** The CUR cell as printed; mapped (or rejected) by the shared core. */
  currency: string;
}

/** Splits the site-name-and-city words of a `#`-less site name at the first
 * tab after the site number, in the raw line, or — when extraction dropped
 * that tab — at the case boundary (`splitAtCase`). Null when neither marks
 * it: the row is then unparseable rather than guessed at. */
function splitSiteAndCity(rawLine: string, siteRef: string, words: readonly string[]): { siteName: string[]; city: string[] } | null {
  return splitAtTab(rawLine, siteRef, words) ?? splitAtCase(words);
}

/**
 * pdf.js occasionally extracts the site-name/city gap as a plain space, so
 * the tab that normally ends the site name is missing. On real invoice
 * 990856 one row reads "58073 BVD NIAGARA Niagara on the Lake", while every
 * other row for that site has the tab. BVD prints the site name in capitals
 * and the city in mixed case, so the site name ends right before the first
 * word holding a lower-case letter. The split is accepted only when there is
 * at least one all-capital word before that word. An all-capital city
 * ("MISSISSAUGA") with no tab still fails.
 */
function splitAtCase(words: readonly string[]): { siteName: string[]; city: string[] } | null {
  const cityStart = words.findIndex((w) => /[a-z]/.test(w));
  if (cityStart < 1) {
    return null;
  }
  return { siteName: words.slice(0, cityStart), city: words.slice(cityStart) };
}

function splitAtTab(rawLine: string, siteRef: string, words: readonly string[]): { siteName: string[]; city: string[] } | null {
  const segments = rawLine.split("\t").map((seg) => tokenize(seg));
  // The segment holding the site number, then the site name's words after
  // it; the site number may close one segment or open the next.
  for (let s = 0; s < segments.length; s++) {
    const at = segments[s]!.lastIndexOf(siteRef);
    if (at === -1) continue;
    const rest = segments[s]!.slice(at + 1);
    const nameWords = rest.length > 0 ? rest : (segments[s + 1] ?? []);
    if (nameWords.length === 0 || nameWords.length >= words.length) {
      return null;
    }
    if (!nameWords.every((w, k) => w === words[k])) {
      return null;
    }
    return { siteName: [...nameWords], city: words.slice(nameWords.length) };
  }
  return null;
}

function readFuelLine(tokens: readonly string[], rawLine: string): FuelLineCells | null {
  let i = tokens.length - 1;
  const currency = (tokens[i] ?? "").toUpperCase();
  if (!CURRENCY_CODE.test(currency)) {
    return null;
  }
  i--;

  const numerics: string[] = [];
  while (i >= 0 && numerics.length < FUEL_TRAILING_NUMERICS && NUMERIC.test(tokens[i]!)) {
    numerics.unshift(tokens[i]!);
    i--;
  }
  if (numerics.length !== FUEL_TRAILING_NUMERICS) {
    return null;
  }

  const prod = tokens[i--] ?? "";
  const state = tokens[i--] ?? "";
  if (!/^[A-Z]{1,2}$/.test(prod) || !/^[A-Z]{2}$/.test(state)) {
    return null;
  }

  // Everything between the timestamp's site number and the state is site
  // name then city. Locate the timestamp from the left: no driver name,
  // unit or auth code looks like a date.
  const dateIndex = tokens.findIndex((t, k) => k > 0 && DATE.test(t));
  if (dateIndex === -1 || dateIndex + 2 > i) {
    return null;
  }
  const date = tokens[dateIndex]!;
  const time = tokens[dateIndex + 1] ?? "";
  const siteRef = tokens[dateIndex + 2] ?? "";
  if (!TIME.test(time)) {
    return null;
  }
  const middle = tokens.slice(dateIndex + 3, i + 1);

  let siteNameWords: string[];
  let cityWords: string[];
  const hashIndex = middle.findLastIndex((t) => t.includes("#"));
  if (hashIndex !== -1) {
    // US: the site name is the token carrying "#" plus the brand word ahead
    // of it; the city is every word after.
    const start = hashIndex > 0 && !NUMERIC.test(middle[hashIndex - 1]!) ? hashIndex - 1 : hashIndex;
    siteNameWords = middle.slice(start, hashIndex + 1);
    cityWords = middle.slice(hashIndex + 1);
  } else {
    const split = splitSiteAndCity(rawLine, siteRef, middle);
    if (!split) {
      return null;
    }
    siteNameWords = split.siteName;
    cityWords = split.city;
  }
  if (cityWords.length === 0) {
    return null;
  }
  i = dateIndex;

  i--;
  // The tractor cell can print blank (real CA invoice 1026203). A unit always
  // carries a digit and a driver name never does, so a digit-free token ahead
  // of the timestamp is the driver and the unit is blank, not the name.
  // Index 0 is the auth code, which carries digits too, so it is never the unit.
  const unit = i >= 1 && /\d/.test(tokens[i] ?? "") ? tokens[i--]! : "";
  const authCode = tokens[0] ?? "";
  // The driver cell can print blank too (real CA invoice 945798, T-127). With
  // a unit present the line is still unambiguous. With neither, nothing marks
  // which cell is missing, so the line stays unparseable rather than guessed.
  const driverName = tokens.slice(1, i + 1).join(" ");
  if (driverName === "" && unit === "") {
    return null;
  }

  return {
    authCode,
    driverName,
    unit,
    occurredAt: `${date} ${time}`,
    siteRef,
    siteName: siteNameWords.join(" "),
    city: cityWords.join(" "),
    state,
    prod,
    numerics: numerics.map(stripGrouping),
    currency,
  };
}

/**
 * The printed Grand Totals block, normalised to the 11 positional columns the
 * shared core reads. Two shapes occur: a full product row, and a sparse row
 * carrying only a final amount ("S 90.50 US"). Any other shape throws rather
 * than being mapped by guesswork, since every column here is money.
 */
function toTotalsRecord(tokens: readonly string[]): string[] | null {
  let label: string;
  let values: string[];
  if (tokens[0] === "Grand" && tokens[1] === "Total") {
    label = "Grand Total";
    values = tokens.slice(2);
  } else if (tokens[0] === "Manual") {
    label = "Manual Transactions"; // the CSV's wording, which reconcile keys on
    values = tokens.slice(1);
  } else if (tokens[0] === "Express") {
    label = "Express Codes";
    values = tokens.slice(1);
  } else if (tokens[0] === "BVD" && tokens[1] === "Codes") {
    // BVD's later invoices print "BVD Codes" for the same total.
    label = "Express Codes";
    values = tokens.slice(2);
  } else if (PRODUCT_CODE_LABELS.has(tokens[0] ?? "")) {
    label = tokens[0]!;
    values = tokens.slice(1);
  } else {
    return null;
  }

  const last = values[values.length - 1] ?? "";
  const currency = CURRENCY_CODE.test(last) ? last : "";
  const figures = (currency ? values.slice(0, -1) : values).map(stripGrouping);

  // QTY through FINAL AMOUNT — nine figures between the label and CUR.
  if (figures.length === 9) {
    return [label, ...figures, currency];
  }
  if (figures.length === 1) {
    // Final amount only — pad the columns this row does not print, so the
    // amount still lands in the FINAL AMOUNT position the core reads.
    return [label, "", "", "", "", "", "", "", "", figures[0]!, currency];
  }
  throw new InvoicePdfFormatError(
    `totals row "${label}" has ${figures.length} figures, expected 9 or 1`,
  );
}

/**
 * Express rows carry five optional text columns (tractor, trailer, driver,
 * CDL, trip) that collapse out of the extracted text when blank, so the same
 * anchor-and-walk approach applies: the money columns and currency code pin
 * the right-hand side, the timestamp and codes pin the left, and whatever
 * text sits between is assigned by position from the left.
 */
/** Payee and notes are free text and can each run to several words
 * ("lumper fees"), so word boundaries cannot separate them — but they are
 * distinct columns, so the layout gap can. Read from the raw line, splitting
 * only on tabs, rather than from the whitespace tokens. */
function readTrailingText(rawLine: string, currency: string): { payee: string; note: string } {
  const separator = new RegExp(`(?:^|[\\t ])${currency}(?=[\\t ]|$)`, "g");
  let lastEnd = -1;
  for (let m = separator.exec(rawLine); m !== null; m = separator.exec(rawLine)) {
    lastEnd = m.index + m[0].length;
  }
  if (lastEnd === -1) {
    return { payee: "", note: "" };
  }
  const parts = rawLine
    .slice(lastEnd)
    .split("\t")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return { payee: parts[0] ?? "", note: parts.slice(1).join(" ") };
}

/** An express code is all digits ("6914006"); a request ID is not
 * ("BC26112912117J7QE6"). */
const EXPRESS_CODE = /^\d+$/;

/**
 * Where the row's auth code sits, or -1. An Express Code's is found by its "E".
 * A Money Code's is all digits, like several of its neighbours, so it is read
 * by column: date, time, "Money", "Code", the code, a request ID when that
 * column is printed and filled, then the auth code.
 */
function findExpressAuth(tokens: readonly string[], hasRequestId: boolean): number {
  if (tokens[2] !== "Money" || tokens[3] !== "Code") {
    return tokens.findIndex((t) => EXPRESS_AUTH.test(t));
  }
  const index = hasRequestId && !NUMERIC.test(tokens[5] ?? "") ? 6 : 5;
  return MONEY_CODE_AUTH.test(tokens[index] ?? "") ? index : -1;
}

/**
 * `hasRequestId`: the table's header printed a REQUEST ID column between the
 * code and the auth code (invoice 1053274, T-135). The request ID is read past
 * and not stored; the code is the token before it. A blank request ID
 * collapses out of the text like any blank cell, leaving the code beside the
 * auth code as before.
 */
function readExpressLine(tokens: readonly string[], rawLine: string, hasRequestId: boolean): string[] | null {
  const authIndex = findExpressAuth(tokens, hasRequestId);
  if (authIndex < 1) {
    return null;
  }
  const date = tokens[0] ?? "";
  const time = tokens[1] ?? "";
  if (!DATE.test(date) || !TIME.test(time)) {
    return null;
  }
  const codeIndex = hasRequestId && !EXPRESS_CODE.test(tokens[authIndex - 1] ?? "") ? authIndex - 2 : authIndex - 1;
  const expressCode = tokens[codeIndex] ?? "";
  if (!EXPRESS_CODE.test(expressCode)) {
    return null;
  }
  const authCodeRef = tokens[authIndex]!;

  const rest = tokens.slice(authIndex + 1);
  // CUR is the first two-letter code straight after three money cells — a
  // two-letter driver name or note word cannot satisfy both.
  const curIndex = rest.findIndex(
    (t, k) => k >= 3 && CURRENCY_CODE.test(t) && [1, 2, 3].every((back) => NUMERIC.test(rest[k - back]!)),
  );
  if (curIndex === -1) {
    return null;
  }
  const currency = rest[curIndex]!;
  // The three cells before the currency code are amount, fee and total.
  const total = rest[curIndex - 1]!;
  const fee = rest[curIndex - 2]!;
  const amount = rest[curIndex - 3]!;

  // Anything before the money block is the optional tractor/trailer/driver/
  // CDL/trip text. A tractor is a bare number; a driver is not.
  const optional = rest.slice(0, curIndex - 3);
  let tractor = "";
  let driver = "";
  if (optional.length > 0 && NUMERIC.test(optional[0]!)) {
    tractor = optional[0]!;
    driver = optional.slice(1).join(" ");
  } else {
    driver = optional.join(" ");
  }

  const { payee, note } = readTrailingText(rawLine, currency);

  // Canonical 14-column express record (EXPRESS_HEADER_PDF order).
  return [
    `${date} ${time}`, expressCode, authCodeRef,
    tractor, "", driver, "", "",
    stripGrouping(amount), stripGrouping(fee), stripGrouping(total),
    currency, payee, note,
  ];
}

/**
 * The fuel section's roll-up lines, by shape: "SUBTOTAL …" after each stop
 * and card, "Sub Total …", "Card # …" and "<card> Fuel Total …" closing a
 * card, and per-product rows ("DF …", "S …") between them. Measured across
 * every real invoice on hand (T-128).
 */
function isFuelRollUp(tokens: readonly string[]): boolean {
  const [first = "", second = "", third = ""] = tokens;
  return (
    first === "SUBTOTAL" ||
    (first === "Sub" && second === "Total") ||
    (first === "Card" && second === "#") ||
    (second === "Fuel" && third === "Total") ||
    (PRODUCT_CODE_LABELS.has(first) && tokens.length > 1 && tokens.slice(1).every((t) => NUMERIC.test(t) || CURRENCY_CODE.test(t)))
  );
}

/** A Manual Transactions row: date, time, amount, fee, total, CUR, then the
 * free-text description (T-128). The three money cells and the currency
 * code pin the shape; the description is every word after. */
function readManualLine(tokens: readonly string[]): string[] | null {
  const [date = "", time = "", amount = "", fee = "", total = "", currency = ""] = tokens;
  if (!DATE.test(date) || !TIME.test(time) || ![amount, fee, total].every((t) => NUMERIC.test(t)) || !CURRENCY_CODE.test(currency)) {
    return null;
  }
  return [`${date} ${time}`, stripGrouping(amount), stripGrouping(fee), stripGrouping(total), currency, tokens.slice(6).join(" ")];
}

/** Header table: the invoice number followed by four date/time pairs
 * (invoice, period start, period end, due), which extraction splits across
 * their own lines. */
function readHeaderRow(lines: readonly string[]): string[] {
  const headerIndex = lines.findIndex((l) => /^Number\b/.test(l) && /Due Date/.test(l));
  if (headerIndex === -1) {
    throw new InvoicePdfFormatError('could not find the invoice header table ("Number ... Due Date")');
  }

  const tokens: string[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    if (/^Client info/i.test(line) || line.startsWith("Fuel Card Transactions")) break;
    tokens.push(...tokenize(line));
  }

  const invoiceNumber = tokens.find((t) => /^\d+$/.test(t) && !DATE.test(t));
  const dates = tokens.filter((t) => DATE.test(t));
  if (!invoiceNumber) {
    throw new InvoicePdfFormatError("no invoice number in the header table");
  }
  if (dates.length < 4) {
    throw new InvoicePdfFormatError(
      `expected 4 dates in the header table (invoice, start, end, due), found ${dates.length}`,
    );
  }

  const [invoiceDate, periodStart, periodEnd, dueDate] = dates;
  return [
    "Invoice Number:", invoiceNumber,
    "Period Start:", periodStart!,
    "Period End:", periodEnd!,
    "Invoice Date:", invoiceDate!,
    "Due Date:", dueDate!,
    "Supplier:", "BVD Petroleum",
    "Supplier Address:", "130 Delta Park Blvd, Brampton, ON L6T 5E7",
    "Bill To:", "2043733 ONTARIO INC.",
    "Bill To Address:", "5 MATAGAMI STREET, BRAMPTON, ON, Canada, L6Y 0M9",
  ];
}

const FUEL_HEADER_RECORD = [
  "Auth Code", "Driver Name", "Unit #", "Date", "Site #", "Site Name",
  "Site City", "Prov/ST", "Prod", "QTY", "Retail", "Billed", "Pre Tax AMT",
  "HST", "GST", "PST", "QST", "Disc Rate", "Disc AMT", "Final AMT", "CUR",
];

/** The express table's column header as later invoices print it: "TYPE BVD
 * CODE" where earlier ones print "EXP. CODE". Same columns, same order. */
const BVD_CODES_HEADER_WORDS = "DATE TYPE BVD CODE AUTH CODE TRACTOR TRAILER DRIVER NAME/ID CDL TRIP # AMOUNT CASHED FEE TOTAL CUR Payee NOTES".split(" ");

/** The same header with a REQUEST ID column before AUTH CODE, as invoice
 * 1053274 prints it (T-135). */
const REQUEST_ID_HEADER_WORDS = "DATE TYPE BVD CODE REQUEST ID AUTH CODE TRACTOR TRAILER DRIVER NAME/ID CDL TRIP # AMOUNT CASHED FEE TOTAL CUR Payee NOTES".split(" ");

const EXPRESS_HEADER_RECORD = [
  "DATE", "EXP. CODE", "AUTH CODE", "TRACTOR", "TRAILER", "DRIVER NAME/ID",
  "CDL", "TRIP #", "AMOUNT CASHED", "FEE", "TOTAL", "CUR", "PAYEE", "NOTES",
];

/** The Manual Transactions table's header (T-128), as real invoice 854048
 * prints it. */
const MANUAL_HEADER_RECORD = ["DATE", "AMOUNT", "FEE", "TOTAL AMOUNT", "CUR", "DESCRIPTION"];

const TOTALS_HEADER_RECORD = [
  "PRODUCT", "QTY", "PRE TAX AMT", "HST", "GST", "PST", "QST", "DISC RATE",
  "DISC AMT", "FINAL AMOUNT", "CUR",
];

const PRODUCT_CODE_LABELS = new Set(["TA", "TF", "DF", "DE", "S", "C", "AD", "O", "L"]);

/**
 * Each table's column header as the PDF prints it. Rows are read by position,
 * so a reordered or renamed column would shift values silently into the
 * wrong field; the printed header is checked instead (T-50). The express
 * header prints "Payee" in mixed case.
 */
interface TableHeader {
  table: "fuel" | "manual" | "express" | "totals";
  words: readonly string[];
}

/** The express table has had three printed headers; every other table has one. */
const ALTERNATE_HEADERS: readonly TableHeader[] = [
  { table: "express", words: BVD_CODES_HEADER_WORDS },
  { table: "express", words: REQUEST_ID_HEADER_WORDS },
];

const PRINTED_HEADERS: readonly TableHeader[] = [
  { table: "fuel", words: FUEL_HEADER_RECORD.join(" ").split(" ") },
  { table: "manual", words: MANUAL_HEADER_RECORD.join(" ").split(" ") },
  { table: "express", words: EXPRESS_HEADER_RECORD.map((c) => (c === "PAYEE" ? "Payee" : c)).join(" ").split(" ") },
  { table: "totals", words: TOTALS_HEADER_RECORD.join(" ").split(" ") },
];

/** Around a page break pdf.js can extract the fuel header and the next card
 * heading as one line (seen on 999217); the heading is printed again on its
 * own line, which is the one read. */
const MERGED_CARD_HEADING = /^Transactions for card \S+$/;

/**
 * The printed column header `tokens` is, or null if it is not one. A line
 * opening with a header's first two words is one, and must then be one of
 * that table's headers exactly — anything else throws rather than being
 * skipped as a roll-up. Two express headers open "DATE TYPE", so the variant
 * is chosen by its full wording, not its opening.
 */
function readColumnHeader(tokens: readonly string[], table: TableHeader["table"]): TableHeader | null {
  const candidates = [headerFor(table), ...ALTERNATE_HEADERS.filter((h) => h.table === table)].filter(
    (h) => tokens[0] === h.words[0] && tokens[1] === h.words[1],
  );
  if (candidates.length === 0) {
    return null;
  }
  const header =
    candidates.find((h) => tokens.slice(0, h.words.length).join(" ") === h.words.join(" ")) ?? candidates[0]!;
  const { words } = header;
  const expected = words.join(" ");
  const printed = tokens.slice(0, words.length).join(" ");
  // When a table's heading closes one page, its header prints there and again
  // at the top of the next, and pdf.js can extract both copies as one line
  // (express table, real invoice 1003335). Each repeat must match exactly.
  let rest = words.length;
  while (rest + words.length <= tokens.length && tokens.slice(rest, rest + words.length).join(" ") === expected) {
    rest += words.length;
  }
  const tail = tokens.slice(rest).join(" ");
  if (printed !== expected || (tail !== "" && !(header.table === "fuel" && MERGED_CARD_HEADING.test(tail)))) {
    throw new InvoicePdfFormatError(
      `the ${header.table} table's column header changed: expected "${words.join(" ")}", found "${tokens.join(" ")}"`,
    );
  }
  return header;
}

function headerFor(table: TableHeader["table"]): TableHeader {
  return PRINTED_HEADERS.find((h) => h.table === table)!;
}

/**
 * Parses the emailed BVD invoice PDF — the **fuller** of BVD's two exports.
 * It is the only one carrying the invoice's own header table (number, period,
 * invoice and due dates) and the only one carrying tractor, trailer, driver,
 * CDL and trip columns on express rows; the portal CSV
 * (`parseInvoiceCsv`) has none of that.
 *
 * The PDF draws its tables with fills rather than ruled lines, so pdf-parse's
 * table extraction finds nothing and the text layer is what gets read. See
 * `readFuelLine` for why rows are parsed by anchoring on shape.
 *
 * Reconstructs the same record shape the CSV path produces and hands off to
 * the shared core (`parseInvoiceRecords`), which is what guarantees the two
 * parsers return identical types (parseInvoicePdf.test.ts asserts it).
 */
export async function parseInvoicePdf(
  input: Buffer,
  productCodes: ReadonlyMap<string, InvoiceProductType>,
): Promise<ParsedInvoice> {
  // Imported here, not at module scope: pdfjs-dist's init code throws when
  // bundled into the Next API route, and every other route imports this file.
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: input });
  let text: string;
  try {
    const result = await parser.getText();
    text = result.text;
  } finally {
    await parser.destroy();
  }

  return parseInvoiceText(text, productCodes);
}

/**
 * The text-to-records half of `parseInvoicePdf`, taking the text layer as
 * pdf-parse extracts it. Exported so that tests can feed it the exact
 * extracted lines behind an extraction quirk (a dropped tab, a doubled
 * header). A generated PDF reproduces those only by accident of glyph
 * placement.
 */
export function parseInvoiceText(
  text: string,
  productCodes: ReadonlyMap<string, InvoiceProductType>,
): ParsedInvoice {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !PAGE_MARKER_PATTERN.test(line) &&
        !PAGE_FOOTER_PATTERN.test(line),
    );

  const records: string[][] = [readHeaderRow(lines)];

  const fuelStart = lines.findIndex((l) => l === "Fuel Card Transactions");
  if (fuelStart === -1) {
    throw new InvoicePdfFormatError('could not find "Fuel Card Transactions" in the extracted text');
  }
  records.push(["Fuel Card Transactions"]);

  let section: TableHeader["table"] = "fuel";
  let seenCard = false;
  /** Whether the current table's column header has been read and checked
   * since its heading. Extraction order around a page break is not the
   * printed order, so the header is not required on the very next line —
   * only before the table's first row. */
  let headerChecked = false;
  /** Whether the express table's header printed a REQUEST ID column (T-135). */
  let expressHasRequestId = false;
  /** An express row whose driver cell wrapped, read once its last line arrives. */
  let pendingExpress: string | null = null;
  const requireHeader = (): void => {
    if (!headerChecked) {
      throw new InvoicePdfFormatError(`a ${section} row came before the ${section} table's column header`);
    }
  };

  for (const line of lines.slice(fuelStart + 1)) {
    const tokens = tokenize(line);
    if (tokens.length === 0) continue;

    if (line === "Manual Transactions") {
      records.push(["Manual Transactions"], MANUAL_HEADER_RECORD);
      section = "manual";
      headerChecked = false;
      continue;
    }
    if (line === "Express Codes" || line === "BVD Codes") {
      records.push(["Express Codes"], EXPRESS_HEADER_RECORD);
      section = "express";
      headerChecked = false;
      continue;
    }
    if (line === "Grand Totals") {
      if (pendingExpress !== null) {
        throw new InvoicePdfFormatError(`unparseable express line: ${JSON.stringify(pendingExpress)}`);
      }
      records.push(["Grand Totals"], TOTALS_HEADER_RECORD);
      section = "totals";
      headerChecked = false;
      continue;
    }
    const header = readColumnHeader(tokens, section);
    if (header !== null) {
      headerChecked = true;
      expressHasRequestId = header.words === REQUEST_ID_HEADER_WORDS;
      continue;
    }
    // The tax registration lines and the product-code Legend follow the
    // totals block. The Legend's rows ("TF Trailer") look like totals rows,
    // so stop before reaching them rather than filtering them out later.
    if (/^Legend$/i.test(line) || /^HST#/i.test(line)) {
      break;
    }

    if (section === "fuel") {
      if (/^Transactions for card/i.test(line)) {
        const cardNumber = tokens[tokens.length - 1] ?? "";
        records.push(["Transactions for card", cardNumber]);
        if (!seenCard) {
          seenCard = true;
        }
        records.push(FUEL_HEADER_RECORD);
        headerChecked = false;
        continue;
      }
      if (!FUEL_AUTH.test(tokens[0] ?? "")) {
        // Only the roll-ups BVD prints are skipped. Anything else — the
        // Manual Transactions table was once read this way (T-128) — fails
        // the file rather than vanishing.
        if (!isFuelRollUp(tokens)) {
          throw new InvoicePdfFormatError(`unexpected line in the fuel section: ${JSON.stringify(line)}`);
        }
        continue;
      }
      requireHeader();
      const cells = readFuelLine(tokens, line);
      if (!cells) {
        throw new InvoicePdfFormatError(`unparseable fuel line: ${JSON.stringify(line)}`);
      }
      records.push([
        cells.authCode, cells.driverName, cells.unit, cells.occurredAt,
        cells.siteRef, cells.siteName, cells.city, cells.state, cells.prod,
        ...cells.numerics, cells.currency,
      ]);
      continue;
    }

    if (section === "manual") {
      if (!DATE.test(tokens[0] ?? "")) {
        if (tokens[0] === "SUBTOTAL") continue;
        throw new InvoicePdfFormatError(`unexpected line in the manual transactions section: ${JSON.stringify(line)}`);
      }
      requireHeader();
      const record = readManualLine(tokens);
      if (!record) {
        throw new InvoicePdfFormatError(`unparseable manual transaction line: ${JSON.stringify(line)}`);
      }
      records.push(record);
      continue;
    }

    if (section === "express") {
      // A long driver name wraps inside its cell, so one row prints over
      // several text lines and only the last carries the money columns
      // (invoice 1061995: "DAVINDER SOMAL /" · "DAVINDER" · "DAVINDER 79263 …").
      // A dated line that does not parse is held, and the lines after it
      // (anything but a SUBTOTAL or a new dated row) are joined to it until
      // the row reads. A row still open when the next row, the totals or the
      // end arrives fails the file, as an unparseable row always did.
      const startsRow = DATE.test(tokens[0] ?? "");
      if (pendingExpress !== null && !startsRow && tokens[0] !== "SUBTOTAL") {
        pendingExpress = `${pendingExpress} ${line}`;
      } else {
        if (pendingExpress !== null) {
          throw new InvoicePdfFormatError(`unparseable express line: ${JSON.stringify(pendingExpress)}`);
        }
        if (!startsRow) {
          continue; // SUBTOTAL
        }
        pendingExpress = line;
      }
      requireHeader();
      const record = readExpressLine(tokenize(pendingExpress), pendingExpress, expressHasRequestId);
      if (record) {
        records.push(record);
        pendingExpress = null;
      }
      continue;
    }

    const totalsRecord = toTotalsRecord(tokens);
    if (totalsRecord) {
      requireHeader();
      records.push(totalsRecord);
    }
  }

  if (pendingExpress !== null) {
    throw new InvoicePdfFormatError(`unparseable express line: ${JSON.stringify(pendingExpress)}`);
  }
  return parseInvoiceRecords(records, productCodes);
}
