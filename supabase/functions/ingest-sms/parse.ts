// Turns an Indian bank / UPI / card SMS into a transaction, or explains why it isn't one.
// Formats vary by bank, so every rule here is a heuristic: anything it can't read is kept in
// raw_messages with a note, so the parser can be improved and the message re-run later.

export type Method = "upi" | "card" | "netbanking" | "atm" | "other";

export type Parsed =
  | {
      kind: "transaction";
      amount: number;
      direction: "debit" | "credit";
      currency: string;
      merchant: string | null;
      account: string | null;
      method: Method;
      occurredAt: Date;
    }
  | { kind: "ignored"; reason: string };

// Messages that mention money but aren't a completed transaction. The OTP rule only fires on an
// actual code ("123456 is your OTP", "OTP: 123456"): many banks append "never share your OTP" to
// every transaction SMS, and those must still be read.
const IGNORE: [RegExp, string][] = [
  [/\b(is your (otp|one[\s-]?time password|verification code)|(otp|verification code)\s*(is|:)\s*\d{4,8})\b/i,
    "one-time password"],
  [/\b(failed|declined|unsuccessful|could not be processed)\b/i, "failed transaction"],
  [/\b(will be debited|is due|due (on|by)|minimum amount due|payment due|bill (is )?generated)\b/i,
    "reminder, not a payment"],
  [/\b(has requested|requested money|collect request)\b/i, "payment request"],
  [/\b(mandate|autopay|e-?mandate)\b[^.]*\b(created|registered|set ?up|activated)\b/i, "mandate set-up"],
];

// "Avl Bal Rs 12,345.67", "Bal Rs.45000.00" and similar would otherwise be mistaken for the
// amount. Only the label and the figure right after it are removed.
const BALANCE_CLAUSE =
  /\b(?:(?:avl\.?|avbl\.?|available|total|current|closing|ledger)\s*)?(?:bal(?:ance)?|credit limit|limit)\b\s*(?:is\s*)?[:\-]?\s*(?:rs\.?|inr|₹)?\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?/gi;

// The lookbehind stops "hours 5" from reading as "rs 5".
const AMOUNT = /(?<![a-z])(rs\.?|inr|₹|usd|cad|eur|gbp|aed|sgd)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i;

const DEBIT_WORDS =
  /\b(debited|debit|spent|paid|sent|withdrawn|withdrawal|purchase|deducted|charged|txn of|transaction of)\b/i;
// "credit card" is a debit-side phrase, so it must not count as a credit.
const CREDIT_WORDS = /\b(credited|credit(?!\s*card)|received|deposited|refund(ed)?|reversal|cashback)\b/i;

const BANK =
  /\b(HDFC|ICICI|SBI|Axis|Kotak|IDFC(?: FIRST)?|Yes Bank|IndusInd|PNB|Bank of Baroda|BOB|Canara|Federal|RBL|Union Bank|IDBI|Paytm Payments Bank|Airtel Payments Bank|Jupiter|Slice|OneCard)\b/i;
const ACCOUNT =
  /\b(?:a\/c|ac|acct|account|card)(?:\s*no\.?)?\s*(?:ending\s*(?:with|in)?\s*)?[x*.\s]*(\d{3,6})\b/i;

// Payment-rail words that show up where a merchant name should be.
const RAIL = /^(upi|imps|neft|rtgs|nach|ach|pos|ecom|p2m|p2a|p2p|mmt|ref|vpa|trf)$/i;
const NOT_A_NAME = /^(your|you|the|rs|inr|bank|card|a\/c|account)$/i;

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

export function parseSms(text: string, receivedAt: Date): Parsed {
  const body = text.replace(/\s+/g, " ").trim();

  for (const [pattern, reason] of IGNORE) {
    if (pattern.test(body)) return { kind: "ignored", reason };
  }

  const withoutBalance = body.replace(BALANCE_CLAUSE, " ");
  const amountMatch = withoutBalance.match(AMOUNT) ?? amountWithoutCurrency(withoutBalance);
  if (!amountMatch) return { kind: "ignored", reason: "no amount found" };
  const amount = Number(amountMatch[2].replace(/,/g, ""));
  if (!(amount > 0)) return { kind: "ignored", reason: "amount is zero" };

  const direction = directionOf(withoutBalance);
  if (!direction) return { kind: "ignored", reason: "can't tell if money went in or out" };

  return {
    kind: "transaction",
    amount,
    direction,
    currency: currencyCode(amountMatch[1]),
    merchant: merchantOf(body, direction),
    account: accountOf(body),
    method: methodOf(body),
    occurredAt: dateOf(body, receivedAt),
  };
}

// Some banks write "debited by 450.00" with no currency marker (SBI UPI alerts do this).
function amountWithoutCurrency(body: string): RegExpMatchArray | null {
  const m = body.match(
    /\b(?:debited|credited|spent|paid|sent|received)\s+(?:by|for|with|of)?\s*([0-9][0-9,]*\.[0-9]{1,2})\b/i,
  );
  return m ? (["", "INR", m[1]] as unknown as RegExpMatchArray) : null;
}

function currencyCode(marker: string): string {
  const m = marker.toLowerCase().replace(".", "");
  return m === "rs" || m === "inr" || m === "₹" ? "INR" : m.toUpperCase();
}

// When both words appear ("Acct debited ...; SWIGGY credited"), the first one describes my account.
function directionOf(body: string): "debit" | "credit" | null {
  const d = body.search(DEBIT_WORDS);
  const c = body.search(CREDIT_WORDS);
  if (d < 0 && c < 0) return null;
  if (d < 0) return "credit";
  if (c < 0) return "debit";
  return d < c ? "debit" : "credit";
}

function merchantOf(body: string, direction: "debit" | "credit"): string | null {
  const stop =
    String.raw`(?=\s+(?:on|via|using|ref|refno|rrn|upi|avl|avbl|txn|for|from|dt|date|at|not)\b|[.,;(]|$)`;
  const name = String.raw`([A-Za-z0-9 &._*'@\/-]{2,50}?)`;
  const patterns: RegExp[] = direction === "debit"
    ? [
        new RegExp(String.raw`;\s*${name}\s+credited`, "i"),                 // ICICI: "...; SWIGGY credited"
        new RegExp(String.raw`\bat\s+${name}${stop}`, "i"),                   // card: "at AMAZON PAY INDIA"
        new RegExp(String.raw`\b(?:trf to|transfer to|paid to|sent to|to vpa|to)\s+${name}${stop}`, "i"),
        /\binfo[:\s-]+([^.;]{2,60})/i,                                         // "Info: UPI-SWIGGY-..."
      ]
    : [
        new RegExp(String.raw`\bfrom\s+(?:vpa\s+)?${name}${stop}`, "i"),
        new RegExp(String.raw`\bby\s+(?:vpa\s+)?${name}${stop}`, "i"),
        /\binfo[:\s-]+([^.;]{2,60})/i,
      ];
  for (const p of patterns) {
    const m = body.match(p);
    const cleaned = m ? cleanMerchant(m[1]) : null;
    if (cleaned) return cleaned;
  }
  return null;
}

function cleanMerchant(raw: string): string | null {
  let s = raw.trim().replace(/^(m\/s\.?|ms\.?)\s+/i, "");
  // "UPI/P2M/123/SWIGGY" → "SWIGGY"
  if (s.includes("/")) {
    s = s.split("/").filter((p) => /[a-z]{2,}/i.test(p) && !RAIL.test(p.trim())).pop() ?? s;
  }
  // A UPI ID like "swiggy.instamart@icici": keep the name part.
  if (s.includes("@")) s = s.split("@")[0];
  const words = s
    .replace(/[._-]+/g, " ")
    .replace(/\b\d{6,}\b.*$/, "")                 // trailing reference numbers
    .replace(/\b(a\/c|acct|account)\b.*$/i, "")
    .split(/\s+/)
    .filter((w) => w && !RAIL.test(w))
    // "UPI-SWIGGY-swiggy@icici" repeats the name
    .filter((w, i, all) => all.findIndex((x) => x.toLowerCase() === w.toLowerCase()) === i);
  s = words.join(" ").trim();
  if (s.length < 2 || NOT_A_NAME.test(s) || /^[x*\d\s]+$/i.test(s)) return null;
  return titleCase(s).slice(0, 40);
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase());
}

function accountOf(body: string): string | null {
  const acct = body.match(ACCOUNT);
  if (!acct) return null;
  const bank = body.match(BANK);
  const last4 = acct[1].slice(-4);
  return bank ? `${bank[1]} ··${last4}` : `··${last4}`;
}

function methodOf(body: string): Method {
  if (/\batm\b|cash withdrawal|withdrawn/i.test(body)) return "atm";
  if (/\bupi\b|\bvpa\b|@[a-z]{2,}\b/i.test(body)) return "upi";
  if (/\bcard\b|\bpos\b/i.test(body)) return "card";
  if (/\b(neft|imps|rtgs|net ?banking|nach)\b/i.test(body)) return "netbanking";
  return "other";
}

// SMS dates are day-first. If the text has no usable date, or an implausible one, the time the
// SMS arrived is used instead: it is almost always within minutes of the payment.
function dateOf(body: string, receivedAt: Date): Date {
  let y: number | undefined, mo: number | undefined, d: number | undefined;

  const iso = body.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  const named = [...body.matchAll(/\b(\d{1,2})[-\/ ]?([A-Za-z]{3})[a-z]*[-\/ ,]*(\d{2,4})\b/g)]
    .find((m) => MONTHS[m[2].toLowerCase()] !== undefined);
  const numeric = body.match(/\b(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})\b/);

  if (iso) {
    [y, mo, d] = [Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])];
  } else if (named) {
    [d, mo, y] = [Number(named[1]), MONTHS[named[2].toLowerCase()], Number(named[3])];
  } else if (numeric) {
    [d, mo, y] = [Number(numeric[1]), Number(numeric[2]) - 1, Number(numeric[3])];
  }
  if (y === undefined || mo === undefined || d === undefined) return receivedAt;
  if (y < 100) y += 2000;
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return receivedAt;

  // Same calendar day (in India) as arrival: keep the arrival time, which is more precise.
  const ist = new Date(receivedAt.getTime() + 5.5 * 3600_000);
  if (ist.getUTCFullYear() === y && ist.getUTCMonth() === mo && ist.getUTCDate() === d) return receivedAt;

  const noonIst = new Date(Date.UTC(y, mo, d, 6, 30)); // 12:00 IST
  const ageDays = (receivedAt.getTime() - noonIst.getTime()) / 86_400_000;
  return ageDays < -1 || ageDays > 60 ? receivedAt : noonIst;
}
