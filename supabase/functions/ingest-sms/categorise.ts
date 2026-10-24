// Picks a category for a new transaction: my own learned rules first (merchant_rules, written when
// I re-categorise something in the app), then built-in keywords for common Indian merchants.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Method } from "./parse.ts";

// Order matters: the first match wins, so specific names sit above broad ones
// ("JioMart" is groceries before "Jio" is a bill; "Prime Video" is a subscription before "Amazon").
const BUILT_IN: [RegExp, string][] = [
  [/netflix|spotify|hotstar|jiocinema|prime video|youtube|google play|apple\.com|itunes|sonyliv|zee5|chatgpt|openai|anthropic|claude\.ai/i,
    "Subscriptions"],
  [/blinkit|zepto|bigbasket|instamart|dmart|jiomart|grofers|more retail|reliance fresh|nature'?s basket|swiggy genie/i,
    "Groceries"],
  [/swiggy|zomato|domino|pizza|kfc|mcdonald|starbucks|cafe|restaurant|eatsure|burger|biryani|haldiram/i,
    "Food & dining"],
  [/uber|\bola\b|rapido|metro|irctc|redbus|fastag|petrol|fuel|hpcl|bpcl|indian oil|iocl|\bshell\b|namma yatri/i,
    "Transport"],
  [/airtel|\bjio\b|vodafone|\bvi\b|bsnl|electricity|bescom|tata power|adani|water bill|gas|broadband|act fibernet|tata play|\bdth\b/i,
    "Bills & utilities"],
  [/apollo|pharmeasy|1mg|netmeds|medplus|hospital|clinic|pharmacy|diagnostic|practo/i, "Health"],
  [/bookmyshow|\bpvr\b|inox|cinema|steam|playstation|district/i, "Entertainment"],
  [/makemytrip|goibibo|cleartrip|indigo|air india|vistara|akasa|spicejet|\boyo\b|airbnb|booking\.com|agoda|ixigo/i,
    "Travel"],
  [/zerodha|groww|upstox|kuvera|mutual fund|\bsip\b|interactive brokers|ibkr|smallcase/i, "Investments"],
  [/\brent\b|nobroker|housing|society|maintenance/i, "Rent & home"],
  [/amazon|flipkart|myntra|ajio|nykaa|meesho|croma|reliance digital|decathlon|ikea|tata cliq/i, "Shopping"],
];

export async function categorise(
  db: SupabaseClient,
  owner: string,
  tx: { merchant: string | null; direction: "debit" | "credit"; method: Method; body: string },
): Promise<number | null> {
  const { data: categories, error } = await db
    .from("categories")
    .select("id, name")
    .eq("user_id", owner);
  if (error || !categories) return null;
  const byName = new Map(categories.map((c) => [c.name, c.id as number]));

  // 1. Learned rules: the longest matching pattern wins ("swiggy instamart" beats "swiggy").
  if (tx.merchant) {
    const { data: rules } = await db
      .from("merchant_rules")
      .select("pattern, category_id")
      .eq("user_id", owner);
    const merchant = tx.merchant.toLowerCase();
    const best = (rules ?? [])
      .filter((r) => merchant.includes(String(r.pattern).toLowerCase()))
      .sort((a, b) => String(b.pattern).length - String(a.pattern).length)[0];
    if (best) return best.category_id as number;
  }

  // 2. Built-in rules.
  if (tx.direction === "credit") {
    if (/salary|\bsal\b|payroll/i.test(tx.body)) return byName.get("Salary & income") ?? null;
    if (/refund|reversal|cashback/i.test(tx.body)) return byName.get("Refunds") ?? null;
    return null;
  }
  if (tx.method === "atm") return byName.get("Cash withdrawal") ?? null;

  // Match on the merchant when we have one: the full SMS mentions bank names such as
  // "Airtel Payments Bank" that would otherwise look like an Airtel bill.
  const haystack = tx.merchant ?? tx.body;
  for (const [pattern, name] of BUILT_IN) {
    if (pattern.test(haystack)) return byName.get(name) ?? null;
  }
  return null;
}
